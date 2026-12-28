import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { configForApp, expandHome, paths, protectedBranchList } from '../config.js';
import type { AppContext } from '../context.js';
import type { BusMessage } from '../server/bus.js';
import type { Card } from '../shared/domain.js';
import { IMAGE_MAX_BYTES, IMAGE_TYPES, sniffImage } from '../shared/images.js';
import { ATTACHMENTS_DIR, loadContract, scriptEnv, type ProjectContract, type ScriptKind } from './contract.js';
import { describeResult, runScript, startScript, stopScript, type ScriptResult } from './scripts.js';
import { isAlive } from '../runner/process.js';
import { RuleError } from '../service/rules.js';

/**
 * The card's life cycle tied to the project contract (card #121, plan of card #116, 2.2):
 *  - setup when the card's worktree is created;
 *  - check as the lock of "Em revisão" (card_submit_for_review);
 *  - "Testar" (preview) on a card in review, with `preview_slots` previews up at once;
 *  - files the check leaves in build/dexm/ attached to the card;
 *  - teardown, worktree and branch removal when the card is done or archived;
 *  - a daily sweep of worktrees whose branch is already in origin's default branch.
 * A repository without `.dexm/project.yml` is left alone by all of it.
 */

const MIN = 60_000;
const SCRIPT_TIMEOUT_MS = 20 * MIN;
const SWEEP_EVERY_MS = 24 * 60 * MIN;
const SWEEP_TICK_MS = 60 * MIN;
const SWEEP_FIRST_MS = 10 * MIN;
const MAX_ATTACHMENTS = 30;

function git(cwd: string, args: string[], timeoutMs = 120_000): { ok: boolean; out: string } {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: timeoutMs });
  if (r.error) return { ok: false, out: r.error.message };
  return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
}

const samePath = (a: string, b: string) => {
  const norm = (p: string) => path.resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
};

const fence = (s: string) => `\n\n\`\`\`\n${s.replace(/```/g, "``'")}\n\`\`\``;

/** The main checkout of the repository a folder belongs to, or null when it is not in a git repository. */
export function mainCheckout(dir: string): string | null {
  if (!fs.existsSync(dir)) return null;
  const common = git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!common.ok) return null;
  const gitDir = common.out.split('\n').pop()!.trim();
  // A normal repository keeps its git dir at <checkout>/.git.
  if (path.basename(gitDir) === '.git') return path.dirname(gitDir);
  const top = git(dir, ['rev-parse', '--show-toplevel']);
  return top.ok ? top.out : null;
}

/** origin's default branch (origin/HEAD), else main, else master; null when origin has none of them. */
export function originDefault(repo: string): string | null {
  const head = git(repo, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  if (head.ok && head.out.startsWith('origin/')) return head.out.slice('origin/'.length);
  for (const name of ['main', 'master']) if (git(repo, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${name}`]).ok) return name;
  return null;
}

export interface WorktreeEntry {
  path: string;
  /** Short branch name; null for a detached HEAD. */
  branch: string | null;
}

/** `git worktree list --porcelain`, the main checkout first. */
export function listWorktrees(repo: string): WorktreeEntry[] {
  const r = git(repo, ['worktree', 'list', '--porcelain']);
  if (!r.ok) return [];
  const out: WorktreeEntry[] = [];
  for (const block of r.out.split(/\n\s*\n/)) {
    const wt = /^worktree (.+)$/m.exec(block);
    if (!wt) continue;
    const br = /^branch refs\/heads\/(.+)$/m.exec(block);
    // git writes forward slashes on Windows too (C:/Users/…); path.resolve gives the form the cards keep (card #721).
    out.push({ path: path.resolve(wt[1].trim()), branch: br ? br[1].trim() : null });
  }
  return out;
}

interface SlotHolder {
  cardId: number;
  /** Process of a preview still running (a dev server, for instance); null once it exited. */
  pid: number | null;
  startedAt: string;
}

/** Preview slots of a repository: index = SLOT. Kept in the settings so a restart still knows them. */
type SlotMap = Record<string, (SlotHolder | null)[]>;
const SLOTS_KEY = 'projectPreviewSlots';
const SWEEP_KEY = 'worktreeSweepAt';

export interface CheckOutcome {
  /** false = the delivery is refused; message says why, for the agent. */
  ok: boolean;
  message: string | null;
  /** The check did not run because another run of it is in progress (not a verdict on the work). */
  busy?: boolean;
}

export interface ProjectInfo {
  /** The contract file, or null when the card's repository has none. */
  file: string | null;
  error: string | null;
  scripts: Partial<Record<ScriptKind, boolean>>;
  previewSlots: number | null;
  /** The slot the card's preview holds, and whether its process is still up. */
  preview: { slot: number; running: boolean; startedAt: string } | null;
  previewBusy: boolean;
}

export interface SweepReport {
  at: string;
  removed: string[];
  kept: { path: string; why: string }[];
}

export class ProjectLifecycle {
  private unsubscribe: (() => void) | null = null;
  private timer: NodeJS.Timeout | null = null;
  private firstTimer: NodeJS.Timeout | null = null;
  /** Cards whose clean-up is running, or already ran and left something behind (no retry on every change). */
  private cleaning = new Set<number>();
  private cleanedOnce = new Set<number>();
  private checking = new Set<number>();
  /** Cards whose preview is starting or running in this process, with the token of that run. */
  private previewing = new Map<number, number>();
  private previewToken = 0;
  /** Cards between the "Testar" click and the start of their preview script. */
  private starting = new Set<number>();
  private sweeping: Promise<SweepReport> | null = null;

  constructor(private ctx: AppContext) {}

  start(): void {
    this.unsubscribe = this.ctx.bus.subscribe((msg) => this.onMessage(msg));
    this.firstTimer = setTimeout(() => void this.sweepIfDue(), SWEEP_FIRST_MS);
    this.firstTimer.unref?.();
    this.timer = setInterval(() => void this.sweepIfDue(), SWEEP_TICK_MS);
    this.timer.unref?.();
  }

  close(): void {
    this.unsubscribe?.();
    if (this.timer) clearInterval(this.timer);
    if (this.firstTimer) clearTimeout(this.firstTimer);
  }

  // ---------- contract and variables ----------

  /** The card's contract: read from its worktree (it is versioned with the card's work), else from the main checkout. */
  contractOf(card: Card): ProjectContract | null {
    if (card.worktreePath && fs.existsSync(card.worktreePath)) {
      const c = loadContract(card.worktreePath);
      if (c) return c;
    }
    const repo = this.repoOf(card);
    return repo ? loadContract(repo) : null;
  }

  /** The main checkout of the card's repository, or null when it has none. */
  repoOf(card: Card): string | null {
    if (card.worktreePath && fs.existsSync(card.worktreePath)) {
      const m = mainCheckout(card.worktreePath);
      if (m) return m;
    }
    if (!card.repoPath) return null;
    return mainCheckout(path.resolve(expandHome(card.repoPath)));
  }

  /** The protected branches that apply to a card: its project's own list, else the settings' (card #122). */
  private protectedFor(card: Card | null): string {
    const app = card?.appId ? this.ctx.service.listApps(true).find((a) => a.id === card.appId) : null;
    return configForApp(this.ctx.config, app).protectedBranches;
  }

  private slots(): SlotMap {
    return this.ctx.service.getSetting<SlotMap>(SLOTS_KEY, {});
  }

  private saveSlots(map: SlotMap): void {
    this.ctx.service.setSetting(SLOTS_KEY, map);
  }

  /** The slot the card holds in its repository's previews; 0 when none. */
  slotOf(cardId: number, repo: string | null): number {
    if (!repo) return 0;
    const idx = (this.slots()[repo] ?? []).findIndex((h) => h?.cardId === cardId);
    return idx < 0 ? 0 : idx;
  }

  private env(contract: ProjectContract, card: Card, worktree: string, repo: string | null): Record<string, string> {
    return scriptEnv(contract, { cardId: card.id, worktree, branch: card.branch ?? '', slot: this.slotOf(card.id, repo) });
  }

  private logFile(cardId: number, kind: string): string {
    const dir = paths.runs();
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, `project-${cardId}-${kind}.log`);
  }

  private comment(cardId: number, bodyMd: string): void {
    try {
      this.ctx.service.addComment(cardId, { author: 'system', bodyMd });
    } catch {
      /* the card may have been deleted */
    }
  }

  private event(cardId: number, type: string, payload: Record<string, unknown>): void {
    try {
      this.ctx.service.recordEvent(cardId, type, payload, 'system');
    } catch {
      /* the card may have been deleted */
    }
  }

  // ---------- setup ----------

  /**
   * Runs `setup` in a worktree just created for the card. Returns a note for the card (success or
   * failure, with the output), or null when the repository has no contract or no setup.
   */
  async setup(card: Card, worktree: string, branch: string | null): Promise<string | null> {
    let contract: ProjectContract | null;
    try {
      contract = loadContract(worktree);
    } catch (err) {
      return `O \`.dexm/project.yml\` deste repositório é inválido; o setup não rodou. ${(err as Error).message}`;
    }
    if (!contract?.setup) return null;
    const repo = mainCheckout(worktree);
    const withBranch = { ...card, branch: branch ?? card.branch, worktreePath: worktree };
    let env: Record<string, string>;
    try {
      env = this.env(contract, withBranch, worktree, repo);
    } catch (err) {
      return `O setup do projeto não rodou: ${(err as Error).message}`;
    }
    const r = await runScript(contract.setup, { cwd: worktree, env, timeoutMs: SCRIPT_TIMEOUT_MS, logFile: this.logFile(card.id, 'setup') });
    this.event(card.id, 'project_setup', { ok: r.ok, code: r.code });
    return describeResult(`O setup do projeto (\`${contract.setup}\`)`, r);
  }

  // ---------- check ----------

  /**
   * The lock of "Em revisão": runs `check` in the card's worktree. A failure refuses the delivery and
   * the message goes back to the agent. On success, what the check left in build/dexm/ is attached.
   * `merge` is the merge queue (card #122) running it on the card brought up to date with the base
   * branch: the wording is about the merge, not about a delivery the agent just made.
   */
  async check(cardId: number, opts: { merge?: boolean } = {}): Promise<CheckOutcome> {
    const card = this.ctx.service.getCard(cardId);
    const wt = card.worktreePath;
    if (!wt || !fs.existsSync(wt)) return { ok: true, message: null };
    let contract: ProjectContract | null;
    try {
      contract = loadContract(wt);
    } catch (err) {
      return {
        ok: false,
        message: opts.merge
          ? `O \`.dexm/project.yml\` do worktree é inválido. ${(err as Error).message}`
          : `Entrega recusada: o \`.dexm/project.yml\` do worktree é inválido. ${(err as Error).message}\n\nCorrija o arquivo e entregue de novo.`,
      };
    }
    if (!contract?.check) return { ok: true, message: null };
    if (this.checking.has(cardId)) return { ok: false, busy: true, message: 'O check deste card já está rodando. Espere ele terminar e entregue de novo.' };
    this.checking.add(cardId);
    try {
      const repo = mainCheckout(wt);
      const out = path.join(wt, ATTACHMENTS_DIR);
      // build/dexm/ belongs to the Board: emptied before each check, so only this check's files are attached.
      fs.rmSync(out, { recursive: true, force: true });
      const env = this.env(contract, card, wt, repo);
      this.ctx.service.addComment(cardId, {
        author: 'system',
        bodyMd: `O Board está rodando o check do projeto (\`${contract.check}\`) ${opts.merge ? 'antes do merge, com a branch atualizada com a base' : 'antes de aceitar a entrega'}.`,
      });
      const r = await runScript(contract.check, { cwd: wt, env, timeoutMs: contract.check_timeout * MIN, logFile: this.logFile(cardId, 'check') });
      this.event(cardId, 'project_check', { ok: r.ok, code: r.code, ms: r.ms });
      const text = describeResult(`O check do projeto (\`${contract.check}\`)`, r);
      if (!r.ok) {
        // The merge queue reports the failure itself (it sends the card back to the agent with this text).
        if (opts.merge) return { ok: false, message: text };
        this.comment(cardId, `${text}\n\nA entrega foi recusada e o card continua com o agente.`);
        return { ok: false, message: `Entrega recusada: ${text}\n\nCorrija o problema, rode o check de novo e entregue outra vez com card_submit_for_review.` };
      }
      const attached = this.attach(cardId, out);
      this.comment(cardId, `${text}${attached ? `\n\n${attached}` : ''}`);
      return { ok: true, message: null };
    } finally {
      this.checking.delete(cardId);
    }
  }

  /**
   * Files the check left in build/dexm/: images go into the card's markdown (stored like a pasted
   * image), anything else (a video, a report) is copied under ~/.dexm/attachments and linked.
   */
  attach(cardId: number, dir: string): string | null {
    if (!fs.existsSync(dir)) return null;
    const files: string[] = [];
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (files.length >= MAX_ATTACHMENTS) return;
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.isFile()) files.push(p);
      }
    };
    walk(dir);
    if (!files.length) return null;
    const images: string[] = [];
    const others: string[] = [];
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    for (const file of files) {
      const rel = path.relative(dir, file).split(path.sep).join('/');
      const buf = fs.readFileSync(file);
      const type = buf.length <= IMAGE_MAX_BYTES ? sniffImage(buf) : null;
      if (type) {
        const name = `${crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32)}.${IMAGE_TYPES[type]}`;
        fs.mkdirSync(paths.images(), { recursive: true });
        const target = path.join(paths.images(), name);
        if (!fs.existsSync(target)) fs.writeFileSync(target, buf);
        images.push(`![${rel}](/images/${name})`);
        continue;
      }
      const target = path.join(paths.attachments(), String(cardId), stamp, ...rel.split('/'));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(file, target);
      try {
        this.ctx.service.addLink(cardId, { kind: 'file', value: target, title: rel }, 'system');
      } catch {
        /* a link the card refuses is still listed below */
      }
      others.push(`- \`${rel}\`: \`${target}\``);
    }
    const parts = [`Anexos do check (\`${ATTACHMENTS_DIR.split(path.sep).join('/')}/\`):`];
    if (images.length) parts.push(images.join('\n\n'));
    if (others.length) parts.push(`Arquivos (também nos links do card):\n${others.join('\n')}`);
    if (files.length >= MAX_ATTACHMENTS) parts.push(`_Só os primeiros ${MAX_ATTACHMENTS} arquivos foram anexados._`);
    return parts.join('\n\n');
  }

  // ---------- ship (merge queue, card #122) ----------

  /**
   * Runs the contract's `ship` in the card's worktree, after the merge queue merged its PR: the
   * deploy tasks that do not fit in the CI. `text` is the result for the card; null when the
   * repository has no `ship`. A failure does not undo the merge (it is already on the base branch).
   */
  async ship(cardId: number): Promise<{ ok: boolean; text: string | null }> {
    const card = this.ctx.service.getCard(cardId);
    const wt = card.worktreePath;
    if (!wt || !fs.existsSync(wt)) return { ok: true, text: null };
    let contract: ProjectContract | null;
    try {
      contract = loadContract(wt);
    } catch (err) {
      return { ok: false, text: `O \`.dexm/project.yml\` do worktree é inválido; o ship não rodou. ${(err as Error).message}` };
    }
    if (!contract?.ship) return { ok: true, text: null };
    let env: Record<string, string>;
    try {
      env = this.env(contract, card, wt, mainCheckout(wt));
    } catch (err) {
      return { ok: false, text: `O ship do projeto não rodou: ${(err as Error).message}` };
    }
    const r = await runScript(contract.ship, { cwd: wt, env, timeoutMs: SCRIPT_TIMEOUT_MS, logFile: this.logFile(cardId, 'ship') });
    this.event(cardId, 'project_ship', { ok: r.ok, code: r.code, ms: r.ms });
    return { ok: r.ok, text: describeResult(`O ship do projeto (\`${contract.ship}\`)`, r) };
  }

  // ---------- preview ("Testar") ----------

  info(cardId: number): ProjectInfo {
    const card = this.ctx.service.getCard(cardId);
    const empty: ProjectInfo = { file: null, error: null, scripts: {}, previewSlots: null, preview: null, previewBusy: this.starting.has(cardId) };
    let contract: ProjectContract | null;
    try {
      contract = this.contractOf(card);
    } catch (err) {
      return { ...empty, error: (err as Error).message };
    }
    if (!contract) return empty;
    const repo = this.repoOf(card);
    const held = repo ? (this.slots()[repo] ?? []).findIndex((h) => h?.cardId === cardId) : -1;
    const holder = held >= 0 && repo ? this.slots()[repo][held] : null;
    return {
      ...empty,
      file: contract.file,
      scripts: { setup: !!contract.setup, check: !!contract.check, preview: !!contract.preview, ship: !!contract.ship, teardown: !!contract.teardown },
      previewSlots: contract.preview_slots,
      preview: holder ? { slot: held, running: this.previewing.has(cardId) || (!!holder.pid && isAlive(holder.pid)), startedAt: holder.startedAt } : null,
    };
  }

  /**
   * "Testar": runs `preview` for the card, in the background. It takes a free slot, or the oldest one
   * when all are taken: that card's preview is stopped (its process, and `preview_stop` when the
   * contract has one). The result goes to the card as a comment.
   */
  async preview(cardId: number): Promise<{ slot: number; replaced: number | null }> {
    const card = this.ctx.service.getCard(cardId);
    const wt = card.worktreePath;
    if (!wt || !fs.existsSync(wt)) throw previewError('Este card não tem worktree: não há o que testar.');
    let contract: ProjectContract | null;
    try {
      contract = loadContract(wt);
    } catch (err) {
      throw previewError((err as Error).message);
    }
    if (!contract) throw previewError('O repositório deste card não tem `.dexm/project.yml`.');
    if (!contract.preview) throw previewError('O `.dexm/project.yml` deste repositório não define `preview`.');
    // Taken before any await, so a second click cannot start another one. A preview that is already
    // running (a dev server) is restarted: its process is stopped below.
    if (this.starting.has(cardId)) throw previewError('O preview deste card já está subindo.');
    this.starting.add(cardId);
    try {
      return await this.startPreview(card, wt, contract, contract.preview, ++this.previewToken);
    } finally {
      this.starting.delete(cardId);
    }
  }

  private async startPreview(card: Card, wt: string, contract: ProjectContract, command: string, token: number): Promise<{ slot: number; replaced: number | null }> {
    const cardId = card.id;
    const repo = mainCheckout(wt) ?? wt;

    const map = this.slots();
    const list = (map[repo] ?? []).slice(0, contract.preview_slots);
    while (list.length < contract.preview_slots) list.push(null);
    let slot = list.findIndex((h) => h?.cardId === cardId);
    let replaced: SlotHolder | null = null;
    if (slot < 0) slot = list.findIndex((h) => !h);
    if (slot < 0) {
      // Every slot taken: the oldest preview goes down.
      slot = list.reduce((best, h, i) => (h && list[best] && h.startedAt < list[best]!.startedAt ? i : best), 0);
      replaced = list[slot];
    }
    const own = list[slot]?.cardId === cardId ? list[slot] : null;
    if (own?.pid) await stopScript(own.pid);
    if (replaced) await this.stopPreview(replaced, cardId);

    const holder: SlotHolder = { cardId, pid: null, startedAt: new Date().toISOString() };
    list[slot] = holder;
    map[repo] = list;
    this.saveSlots(map);

    let env: Record<string, string>;
    try {
      env = this.env(contract, card, wt, repo);
    } catch (err) {
      throw previewError((err as Error).message);
    }
    const log = this.logFile(cardId, 'preview');
    this.previewing.set(cardId, token);
    const run = startScript(command, { cwd: wt, env, logFile: log });
    holder.pid = run.pid;
    this.updateHolder(repo, slot, holder);
    this.event(cardId, 'project_preview', { slot, replaced: replaced?.cardId ?? null });
    this.ctx.bus.publish({ type: 'card.changed', cardId, data: {} });
    void run.done.then((r) => this.previewEnded(cardId, repo, slot, r, command, log, token));
    return { slot, replaced: replaced?.cardId ?? null };
  }

  private updateHolder(repo: string, slot: number, holder: SlotHolder): void {
    const map = this.slots();
    const list = map[repo] ?? [];
    if (list[slot]?.cardId !== holder.cardId) return;
    list[slot] = { ...holder };
    map[repo] = list;
    this.saveSlots(map);
  }

  private previewEnded(cardId: number, repo: string, slot: number, r: ScriptResult, command: string, log: string, token: number): void {
    // A newer "Testar" of the same card replaced this run: its end says nothing about the new one.
    if (this.previewing.get(cardId) !== token) return;
    this.previewing.delete(cardId);
    const map = this.slots();
    const holder = map[repo]?.[slot];
    if (holder?.cardId === cardId) this.updateHolder(repo, slot, { ...holder, pid: null });
    this.comment(cardId, `${describeResult(`O preview (\`${command}\`, slot ${slot})`, r)}\n\nLog completo: \`${log}\``);
  }

  /** Brings a card's preview down: its process, then `preview_stop` when the contract has one. */
  private async stopPreview(holder: SlotHolder, byCard: number | null): Promise<void> {
    await stopScript(holder.pid);
    let card: Card;
    try {
      card = this.ctx.service.getCard(holder.cardId);
    } catch {
      return;
    }
    const wt = card.worktreePath;
    let note = byCard ? `O preview deste card foi derrubado pelo "Testar" do card #${byCard}.` : 'O preview deste card foi derrubado.';
    if (wt && fs.existsSync(wt)) {
      try {
        const contract = loadContract(wt);
        if (contract?.preview_stop) {
          const r = await runScript(contract.preview_stop, { cwd: wt, env: this.env(contract, card, wt, mainCheckout(wt)), timeoutMs: SCRIPT_TIMEOUT_MS });
          note += `\n\n${describeResult(`O preview_stop (\`${contract.preview_stop}\`)`, r)}`;
        }
      } catch (err) {
        note += `\n\n${(err as Error).message}`;
      }
    }
    if (byCard) this.comment(holder.cardId, note);
  }

  private releaseSlot(cardId: number, repo: string | null): SlotHolder | null {
    if (!repo) return null;
    const map = this.slots();
    const list = map[repo];
    if (!list) return null;
    const idx = list.findIndex((h) => h?.cardId === cardId);
    if (idx < 0) return null;
    const holder = list[idx];
    list[idx] = null;
    map[repo] = list;
    this.saveSlots(map);
    return holder;
  }

  // ---------- done / archived ----------

  private onMessage(msg: BusMessage): void {
    if (msg.type !== 'card.changed' || !msg.cardId) return;
    const id = msg.cardId;
    let card: Card;
    try {
      card = this.ctx.service.getCard(id);
    } catch {
      return;
    }
    const finished = card.status === 'done' || card.archived;
    if (!finished) {
      this.cleanedOnce.delete(id);
      return;
    }
    if (!card.worktreePath || this.cleaning.has(id) || this.cleanedOnce.has(id)) return;
    // Its worktree was only found after the end (card #188): recording it must not delete the folder.
    if (this.ctx.service.adoptedAfterEnd(id)) return;
    void this.cleanup(id);
  }

  /**
   * A card done or archived: teardown, preview slot released, `git worktree remove` (only a clean
   * worktree), local branch deleted when it is already in origin's default branch, and the same branch
   * on origin, deleted by the Board. Only for a repository with `.dexm/project.yml`.
   */
  async cleanup(cardId: number): Promise<string | null> {
    if (this.cleaning.has(cardId)) return null;
    this.cleaning.add(cardId);
    try {
      return await this.doCleanup(cardId);
    } finally {
      this.cleaning.delete(cardId);
      this.cleanedOnce.add(cardId);
    }
  }

  private async doCleanup(cardId: number): Promise<string | null> {
    const card = this.ctx.service.getCard(cardId);
    const wt = card.worktreePath;
    if (!wt) return null;
    const repo = this.repoOf(card);
    if (!repo || samePath(repo, wt)) return null;
    let contract: ProjectContract | null;
    try {
      contract = this.contractOf(card);
    } catch (err) {
      const note = `A limpeza do card não rodou: ${(err as Error).message}`;
      this.comment(cardId, note);
      return note;
    }
    if (!contract) return null;
    if (this.ctx.service.hasRunningExecution(cardId)) return null;

    const lines: string[] = [];
    const holder = this.releaseSlot(cardId, repo);
    if (holder) await this.stopPreview(holder, null);
    if (fs.existsSync(wt) && contract.teardown) {
      let r: ScriptResult;
      try {
        r = await runScript(contract.teardown, { cwd: wt, env: this.env(contract, card, wt, repo), timeoutMs: SCRIPT_TIMEOUT_MS, logFile: this.logFile(cardId, 'teardown') });
      } catch (err) {
        r = { ok: false, code: null, timedOut: false, output: (err as Error).message, ms: 0 };
      }
      lines.push(describeResult(`O teardown (\`${contract.teardown}\`)`, r));
    }
    const removed = removeWorktree(repo, wt, card.branch, this.protectedFor(card), card.baseBranch || this.ctx.config.defaultBaseBranch);
    lines.push(...removed.notes);
    this.ctx.service.setRunFields(cardId, {
      ...(removed.worktreeGone ? { worktreePath: null } : {}),
      ...(removed.branchGone ? { branch: null } : {}),
    });
    this.event(cardId, 'project_cleanup', { worktreeGone: removed.worktreeGone, branchGone: removed.branchGone, remoteGone: removed.remoteGone });
    const note = `Limpeza do card (contrato \`.dexm/project.yml\`):\n\n${lines.join('\n\n')}`;
    this.comment(cardId, note);
    return note;
  }

  // ---------- daily sweep ----------

  private async sweepIfDue(): Promise<void> {
    const last = this.ctx.service.getSetting<string | null>(SWEEP_KEY, null);
    if (last && Date.now() - Date.parse(last) < SWEEP_EVERY_MS - SWEEP_TICK_MS) return;
    try {
      await this.sweep();
    } catch (err) {
      console.warn(`Faxina de worktrees falhou: ${(err as Error).message}`);
    }
  }

  /** The repositories the sweep looks at: those of the projects and of the cards, with a contract in the main checkout. */
  private sweepRepos(): string[] {
    const dirs = new Set<string>();
    for (const app of this.ctx.service.listApps()) if (app.path) dirs.add(path.resolve(expandHome(app.path)));
    const rows = this.ctx.db.prepare("SELECT DISTINCT repo_path FROM cards WHERE repo_path IS NOT NULL AND repo_path != ''").all() as { repo_path: string }[];
    for (const r of rows) dirs.add(path.resolve(expandHome(r.repo_path)));
    const repos = new Set<string>();
    for (const d of dirs) {
      const m = mainCheckout(d);
      if (!m) continue;
      try {
        if (loadContract(m)) repos.add(m);
      } catch {
        /* an invalid contract: left alone */
      }
    }
    return [...repos];
  }

  /**
   * Removes the worktrees whose branch is already in origin's default branch: never the main checkout,
   * a protected branch, a worktree with uncommitted work, or the worktree of a card still in progress.
   */
  sweep(): Promise<SweepReport> {
    if (!this.sweeping) {
      this.sweeping = this.doSweep().finally(() => {
        this.sweeping = null;
      });
    }
    return this.sweeping;
  }

  private async doSweep(): Promise<SweepReport> {
    const report: SweepReport = { at: new Date().toISOString(), removed: [], kept: [] };
    const cards = this.ctx.db.prepare('SELECT id FROM cards WHERE worktree_path IS NOT NULL').all() as { id: number }[];
    const byPath = new Map<string, Card>();
    for (const { id } of cards) {
      const c = this.ctx.service.getCard(id);
      if (c.worktreePath) byPath.set(path.resolve(c.worktreePath), c);
    }
    const isProtected = (b: string, card?: Card) => protectedBranchList(this.protectedFor(card ?? null)).some((p) => (p.endsWith('*') ? b.startsWith(p.slice(0, -1)) : b === p));
    for (const repo of this.sweepRepos()) {
      git(repo, ['fetch', '--quiet', '--prune', 'origin']);
      git(repo, ['worktree', 'prune']);
      const base = originDefault(repo);
      if (!base) continue;
      const [, ...worktrees] = listWorktrees(repo);
      for (const wt of worktrees) {
        if (!wt.branch || wt.branch === base || isProtected(wt.branch, byPath.get(path.resolve(wt.path)))) continue;
        if (!fs.existsSync(wt.path)) continue;
        if (!git(repo, ['merge-base', '--is-ancestor', `refs/heads/${wt.branch}`, `refs/remotes/origin/${base}`]).ok) continue;
        const card = byPath.get(path.resolve(wt.path));
        if (card && card.status !== 'done' && !card.archived) {
          report.kept.push({ path: wt.path, why: `card #${card.id} ainda não foi concluído` });
          continue;
        }
        const dirty = git(wt.path, ['status', '--porcelain']);
        if (!dirty.ok || dirty.out) {
          report.kept.push({ path: wt.path, why: 'alterações não commitadas' });
          continue;
        }
        // The worktree's own contract, for its teardown (CARD_ID from the card, or from the cb/<id>- branch).
        let contract: ProjectContract | null = null;
        try {
          contract = loadContract(wt.path);
        } catch {
          contract = null;
        }
        const cardId = card?.id ?? Number(/^cb\/(\d+)-/.exec(wt.branch)?.[1] ?? 0);
        if (contract?.teardown) {
          const env = scriptEnv(contract, { cardId, worktree: wt.path, branch: wt.branch, slot: this.slotOf(cardId, repo) });
          await runScript(contract.teardown, { cwd: wt.path, env, timeoutMs: SCRIPT_TIMEOUT_MS });
        }
        const r = git(repo, ['worktree', 'remove', wt.path]);
        if (!r.ok) {
          report.kept.push({ path: wt.path, why: r.out });
          continue;
        }
        git(repo, ['branch', '-D', wt.branch]);
        report.removed.push(wt.path);
        if (card) {
          this.releaseSlot(card.id, repo);
          this.ctx.service.setRunFields(card.id, { worktreePath: null, branch: null });
          this.comment(card.id, `A faxina diária removeu o worktree \`${wt.path}\` e a branch local \`${wt.branch}\`, que já está em \`origin/${base}\`.`);
        }
      }
    }
    this.ctx.service.setSetting(SWEEP_KEY, report.at);
    this.ctx.service.setSetting('worktreeSweepReport', report);
    if (report.removed.length) console.log(`Faxina de worktrees: ${report.removed.length} removido(s).`);
    return report;
  }
}

const previewError = (message: string) => new RuleError('preview_unavailable', message, 409);

export interface RemoveResult {
  worktreeGone: boolean;
  branchGone: boolean;
  remoteGone: boolean;
  notes: string[];
}

/**
 * `git worktree remove` (never forced: a worktree with uncommitted work stays) and the branch, local
 * and on origin, only when it is already in origin's base branch (or the local one, without origin).
 * Protected branches and the base itself are never deleted.
 */
export function removeWorktree(repo: string, wt: string, branch: string | null, protectedBranches: string, baseName: string): RemoveResult {
  const res: RemoveResult = { worktreeGone: false, branchGone: false, remoteGone: false, notes: [] };
  if (!fs.existsSync(wt)) {
    git(repo, ['worktree', 'prune']);
    res.worktreeGone = true;
  } else {
    const status = git(wt, ['status', '--porcelain']);
    if (!status.ok || status.out) {
      res.notes.push(`O worktree \`${wt}\` ficou: tem alterações não commitadas.${status.out ? fence(status.out) : ''}`);
    } else {
      const r = git(repo, ['worktree', 'remove', wt]);
      if (r.ok) {
        res.worktreeGone = true;
        res.notes.push(`Worktree \`${wt}\` removido.`);
      } else {
        res.notes.push(`Não consegui remover o worktree \`${wt}\`: ${r.out}`);
      }
    }
  }
  if (!branch || !res.worktreeGone) return res;
  const protectedList = protectedBranchList(protectedBranches);
  const isProtected = protectedList.some((p) => (p.endsWith('*') ? branch.startsWith(p.slice(0, -1)) : branch === p));
  if (isProtected || branch === baseName) {
    res.notes.push(`A branch \`${branch}\` é protegida ou é a base: ficou.`);
    return res;
  }
  const hasOrigin = git(repo, ['remote', 'get-url', 'origin']).ok;
  if (hasOrigin) git(repo, ['fetch', '--quiet', '--prune', 'origin']);
  const baseRef = hasOrigin && git(repo, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${baseName}`]).ok
    ? `refs/remotes/origin/${baseName}`
    : hasOrigin && originDefault(repo)
      ? `refs/remotes/origin/${originDefault(repo)}`
      : `refs/heads/${baseName}`;
  const localExists = git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).ok;
  const remoteExists = hasOrigin && git(repo, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`]).ok;
  const merged = (ref: string) => git(repo, ['merge-base', '--is-ancestor', ref, baseRef]).ok;
  const shortBase = baseRef.replace(/^refs\/(remotes|heads)\//, '');
  if (localExists) {
    if (merged(`refs/heads/${branch}`)) {
      const d = git(repo, ['branch', '-D', branch]);
      res.branchGone = d.ok;
      res.notes.push(d.ok ? `Branch local \`${branch}\` apagada (já está em \`${shortBase}\`).` : `Não consegui apagar a branch local \`${branch}\`: ${d.out}`);
    } else {
      res.notes.push(`A branch local \`${branch}\` ficou: ainda não está em \`${shortBase}\`.`);
    }
  } else {
    res.branchGone = true;
  }
  if (remoteExists) {
    if (merged(`refs/remotes/origin/${branch}`)) {
      // The Board deletes the remote branch itself; agents are never allowed to.
      const d = git(repo, ['push', '--quiet', 'origin', '--delete', branch], 60_000);
      res.remoteGone = d.ok;
      res.notes.push(d.ok ? `Branch remota \`origin/${branch}\` apagada.` : `Não consegui apagar \`origin/${branch}\`: ${d.out}`);
    } else {
      res.notes.push(`A branch remota \`origin/${branch}\` ficou: ainda não está em \`${shortBase}\`.`);
    }
  }
  return res;
}
