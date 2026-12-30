import crossSpawn from 'cross-spawn';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { configForApp, protectedBranchList } from '../config.js';
import type { AppContext } from '../context.js';
import { nowIso } from '../db/index.js';
import { githubSlug } from '../publish/mirror.js';
import { deleteEntry, getEntry, hasEntry, insertEntry, listEntries, updateEntry } from '../service/merge-store.js';
import { RuleError } from '../service/rules.js';
import { PRODUCT_NAME } from '../shared/brand.js';
import type { App, BaseCardRef, Card, MergeStep } from '../shared/domain.js';
import { originBase } from './branch-status.js';
import { mainCheckout } from './lifecycle.js';

/**
 * The merge queue on approval (card #122, plan of card #116, 2.2 item 4).
 *
 * Approving a card of a project with `autoMerge` on does not close the card: it enters its
 * repository's queue, which works on one card at a time. For the card at the head:
 *   1. `git merge origin/<base>` into the card's branch (no rebase, nothing forced);
 *   2. the contract's `check`;
 *   3. push of the branch, then the PR (an open one is marked ready; a new one is opened ready);
 *   4. wait for the CI of the PR;
 *   5. `gh pr merge --merge`, run by this code (an agent may merge only a cb/* PR, any base, bin/merge-guard.mjs);
 *   6. the contract's `ship`;
 *   7. `teardown`, worktree and branch clean-up (card #121) and the card goes to "Concluída".
 * A conflict, a red `check` or a red CI sends the card back to the agent with the task and the log.
 * What is not the work's fault (no `gh`, a refused push, a PR GitHub will not merge) leaves the card in
 * "Em revisão" with the reason, to approve again once it is fixed. Every step is safe to repeat: a
 * restart resumes the queue, and approving a card whose PR is already merged goes straight to `ship`.
 *
 * A card that depends on another (card #124, `baseCardId`) is approved and queued like any other, but the
 * queue does not take it until the card it depends on is done: it waits, with the reason on its entry.
 * When that card is done, the cards that depend on it and are not in the queue receive `git merge
 * origin/<base>` (a conflict sends them back to the agent); the ones in the queue get the same merge as
 * the first step of their own turn, which also sends a conflict back to the agent.
 */

export interface ExecResult {
  /** Exit code; null when the command could not start or was killed. */
  code: number | null;
  stdout: string;
  stderr: string;
}

export type Exec = (cmd: string, args: string[], cwd: string, opts?: { env?: NodeJS.ProcessEnv; timeoutMs?: number }) => Promise<ExecResult>;

export interface MergeQueueOptions {
  /** Runs git and gh. Tests replace it to stand in for GitHub. */
  exec?: Exec;
  /** Wait between looks at the PR's checks. */
  ciPollMs?: number;
  /** How long a PR may show no checks at all before it counts as a repository without CI. */
  ciGraceMs?: number;
  /** How long the CI may take before the queue gives up on it. */
  ciTimeoutMs?: number;
  /** Wait between attempts to merge a PR GitHub still calls not mergeable. */
  mergeRetryMs?: number;
}

const DEFAULTS = {
  ciPollMs: 20_000,
  ciGraceMs: 3 * 60_000,
  ciTimeoutMs: 60 * 60_000,
  mergeRetryMs: 5_000,
};
/** Times the card is brought up to date again because the base branch moved while it waited. */
const MAX_PASSES = 3;
const MERGE_ATTEMPTS = 3;
const NET_TIMEOUT_MS = 5 * 60_000;
/**
 * Above `http.postBuffer` (1 MB by default) git sends the pack over HTTPS in chunks, without its size,
 * and GitHub may answer HTTP 400 ("RPC failed; HTTP 400 ... the remote end hung up unexpectedly"):
 * a 3 MB branch with images never left the machine (card #213). Up to this size it goes in one piece.
 */
const PUSH_BUFFER_BYTES = 256 * 1024 * 1024;
const LOG_TAIL = 3500;

export const defaultExec: Exec = (cmd, args, cwd, opts = {}) =>
  new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let child;
    try {
      child = crossSpawn(cmd, args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', ...opts.env }, windowsHide: true });
    } catch (err) {
      resolve({ code: null, stdout: '', stderr: (err as Error).message });
      return;
    }
    child.stdin?.end();
    const timer = opts.timeoutMs ? setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs) : null;
    timer?.unref?.();
    child.stdout?.on('data', (d: Buffer) => {
      stdout = (stdout + d.toString()).slice(-400_000);
    });
    child.stderr?.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-100_000);
    });
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      resolve({ code: null, stdout, stderr: `${stderr}\n${err.message}`.trim() });
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });

const text = (r: ExecResult) => `${r.stdout}${r.stderr ? `\n${r.stderr}` : ''}`.trim();
const tail = (s: string, n = LOG_TAIL) => (s.length > n ? `…${s.slice(-n)}` : s);
const fence = (s: string) => `\n\n\`\`\`\n${tail(s.trim()).replace(/```/g, "``'")}\n\`\`\``;
const sleep = (ms: number) =>
  new Promise<void>((res) => {
    const t = setTimeout(res, ms);
    t.unref?.();
  });
const samePath = (a: string, b: string) => {
  const norm = (p: string) => path.resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
};
const isProtected = (branch: string, list: string[]) => list.some((p) => (p.endsWith('*') ? branch.startsWith(p.slice(0, -1)) : branch === p));

/** How a card's turn in the queue ended. */
type Outcome =
  | { kind: 'done'; merged: boolean; notes: string[] }
  /** Back to the agent: the work has to change (a conflict to resolve, a check or a CI to fix). */
  | { kind: 'agent'; task: string; why: string; instructions: string; log: string }
  /** Stays in "Em revisão": not the work's fault, or something only the user can decide. */
  | { kind: 'user'; bodyMd: string }
  | { kind: 'cancelled' }
  /** The Board is closing; the entry stays and the next start resumes it. */
  | { kind: 'shutdown' };

const toUser = (bodyMd: string): Outcome => ({ kind: 'user', bodyMd });

/** What a pass of the pipeline asks next. */
type Pass = Outcome | { kind: 'again'; why: string } | null;

interface Run {
  cardId: number;
  wt: string;
  branch: string;
  repo: string;
  slug: string;
  base: string;
  /** refs/remotes/origin/<base> */
  ref: string;
  protectedList: string[];
  prUrl: string | null;
}

interface PullRequest {
  url: string;
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  isDraft: boolean;
}

interface CheckLine {
  name: string;
  bucket: string;
  link: string;
}

const PASS_STATES = new Set(['pass', 'success', 'neutral']);
const SKIP_STATES = new Set(['skipping', 'skipped']);
const FAIL_STATES = new Set(['fail', 'failure', 'error', 'cancel', 'cancelled', 'timed_out', 'action_required', 'startup_failure', 'stale']);

/**
 * gh's own bucket (pass, fail, pending, skipping, cancel), or the check's state when there is no
 * bucket. A value nobody knows counts as pending: the queue waits (and ends in a timeout) instead of
 * merging on a state it does not understand.
 */
function bucketOf(raw: unknown): 'pass' | 'skipping' | 'fail' | 'pending' {
  const v = String(raw ?? '').toLowerCase();
  if (PASS_STATES.has(v)) return 'pass';
  if (SKIP_STATES.has(v)) return 'skipping';
  if (FAIL_STATES.has(v)) return 'fail';
  return 'pending';
}

/** `gh pr checks --json name,bucket,state,link`; null when the text is not that JSON. */
export function parseChecks(stdout: string): CheckLine[] | null {
  try {
    const data = JSON.parse(stdout.trim());
    if (!Array.isArray(data)) return null;
    return data.map((c) => ({ name: String(c?.name ?? ''), bucket: bucketOf(c?.bucket ?? c?.state), link: String(c?.link ?? '') }));
  } catch {
    return null;
  }
}

export type MergePlan = { kind: 'off' } | { kind: 'skip'; why: string } | { kind: 'queue'; repo: string };

export class MergeQueue {
  private working = new Set<string>();
  private closed = false;
  private unsubscribe: (() => void) | null = null;
  private exec: Exec;
  private o: typeof DEFAULTS;

  constructor(
    private ctx: AppContext,
    opts: MergeQueueOptions = {},
  ) {
    this.exec = opts.exec ?? defaultExec;
    this.o = {
      ciPollMs: opts.ciPollMs ?? DEFAULTS.ciPollMs,
      ciGraceMs: opts.ciGraceMs ?? DEFAULTS.ciGraceMs,
      ciTimeoutMs: opts.ciTimeoutMs ?? DEFAULTS.ciTimeoutMs,
      mergeRetryMs: opts.mergeRetryMs ?? DEFAULTS.mergeRetryMs,
    };
  }

  /** Resumes what a restart interrupted: the card that was being merged goes back to waiting its turn. */
  start(): void {
    const { db } = this.ctx;
    const entries = listEntries(db);
    for (const e of entries) {
      if (e.state === 'running') updateEntry(db, e.cardId, { state: 'queued', step: null, detail: 'Retomando depois de reiniciar o Board', startedAt: null });
    }
    for (const repo of new Set(entries.map((e) => e.repo))) void this.pump(repo);
    // A card that others depend on is done: they may go on (card #124). Any way of finishing counts, the queue's or a manual one.
    this.unsubscribe?.();
    this.unsubscribe = this.ctx.bus.subscribe((msg) => {
      if (msg.type !== 'card.changed' || msg.cardId === undefined) return;
      if (msg.data?.to !== 'done' || msg.data?.from === 'done') return;
      void this.onCardDone(msg.cardId);
    });
  }

  close(): void {
    this.closed = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  // ---------- approval ----------

  /** Whether approving this card goes through the queue; and if the project wants it but it cannot, why. */
  plan(card: Card): MergePlan {
    const app: App | null = card.appId ? (this.ctx.service.listApps(true).find((a) => a.id === card.appId) ?? null) : null;
    if (!app?.autoMerge) return { kind: 'off' };
    return this.target(card);
  }

  /** Whether the card's branch can go through the queue: its own worktree, of a GitHub repository. */
  private target(card: Card): Exclude<MergePlan, { kind: 'off' }> {
    if (!card.worktreePath || !card.branch || !fs.existsSync(card.worktreePath)) return { kind: 'skip', why: 'o card não tem worktree com branch (não há código a mesclar)' };
    const repo = mainCheckout(card.worktreePath);
    if (!repo || samePath(repo, card.worktreePath)) return { kind: 'skip', why: 'o card não roda num worktree próprio' };
    const origin = spawnSync('git', ['config', '--get', 'remote.origin.url'], { cwd: repo, encoding: 'utf8', windowsHide: true });
    const url = origin.status === 0 ? origin.stdout.trim() : '';
    if (!url) return { kind: 'skip', why: 'o repositório não tem o remoto `origin`' };
    if (!githubSlug(url)) return { kind: 'skip', why: 'o `origin` não é do GitHub' };
    return { kind: 'queue', repo };
  }

  /**
   * The user approves a card. A project without `autoMerge` approves as always (the card goes to
   * "Concluída"); with it the card enters the queue of its repository and stays in "Em revisão" until
   * the merge is done.
   */
  approve(cardId: number): Card {
    const { service, db } = this.ctx;
    const card = service.getCard(cardId);
    const plan = this.plan(card);
    if (plan.kind === 'off') return service.approve(cardId);
    if (card.status !== 'review') throw new RuleError('wrong_status', 'Só se aprova um card em "Em revisão".');
    if (hasEntry(db, cardId)) throw new RuleError('in_merge_queue', 'Este card já está na fila de merge.');
    if (plan.kind === 'skip') {
      service.addComment(cardId, { author: 'system', bodyMd: `O projeto liga a fila de merge, mas ela não rodou: ${plan.why}. O card foi aprovado sem merge automático.` });
      return service.approve(cardId);
    }
    service.recordEvent(cardId, 'approved', { queued: true }, 'user');
    insertEntry(db, cardId, plan.repo);
    const info = service.getCard(cardId).mergeQueue;
    const blocker = this.blocker(cardId);
    service.addComment(cardId, {
      author: 'system',
      bodyMd:
        `Aprovado. O card entrou na fila de merge${info ? ` (posição ${info.position} de ${info.total})` : ''}: a fila trabalha num card por vez neste repositório, atualiza a branch com a base, roda o check, abre o PR, espera o CI e faz o merge.` +
        (blocker ? `\n\nEste card depende do card #${blocker.id} (${blocker.title}): a fila só o pega depois que o #${blocker.id} estiver concluído.` : ''),
    });
    this.changed(cardId);
    void this.pump(plan.repo);
    return service.getCard(cardId);
  }

  /**
   * The card's merge button (card #178): the same pipeline for any card with a worktree, whatever its
   * project. It does not approve: the card stays where it is, and keeps its worktree until it is done.
   */
  mergeNow(cardId: number): Card {
    const { service, db } = this.ctx;
    const card = service.getCard(cardId);
    if (hasEntry(db, cardId)) throw new RuleError('in_merge_queue', 'Este card já está na fila de merge.');
    if (card.status === 'running' || card.status === 'ready' || service.hasRunningExecution(cardId)) {
      throw new RuleError('wrong_status', 'O agente está com este card: faça o merge quando ele entregar.');
    }
    const blocker = this.blocker(cardId);
    if (blocker) throw new RuleError('depends_on_card', `Este card depende do card #${blocker.id}, que ainda não foi concluído.`);
    const plan = this.target(card);
    if (plan.kind === 'skip') throw new RuleError('cannot_merge', `Não dá para fazer o merge: ${plan.why}.`);
    service.recordEvent(cardId, 'merge_asked', {}, 'user');
    insertEntry(db, cardId, plan.repo, true);
    this.note(cardId, 'Merge pedido por você: a fila atualiza a branch com a base, roda o check, abre o PR, espera o CI e faz o merge.');
    this.changed(cardId);
    void this.pump(plan.repo);
    return service.getCard(cardId);
  }

  /** Takes the card out of the queue. The one being merged stops at the end of its current step. */
  cancel(cardId: number): Card {
    const { service, db } = this.ctx;
    const entry = getEntry(db, cardId);
    if (!entry) throw new RuleError('not_in_queue', 'O card não está na fila de merge.');
    if (entry.state === 'queued') {
      deleteEntry(db, cardId);
      service.recordEvent(cardId, 'merge_cancelled', {}, 'user');
      service.addComment(cardId, { author: 'system', bodyMd: `A fila de merge foi cancelada por você.${entry.manual ? '' : ' O card continua em "Em revisão".'}` });
    } else {
      updateEntry(db, cardId, { cancelRequested: true, detail: 'Cancelando ao fim da etapa atual' });
    }
    this.changed(cardId);
    return service.getCard(cardId);
  }

  // ---------- the queue ----------

  private changed(cardId: number): void {
    this.ctx.bus.publish({ type: 'card.changed', cardId, data: {} });
  }

  private cancelled(cardId: number): boolean {
    return getEntry(this.ctx.db, cardId)?.cancelRequested ?? true;
  }

  private setStep(cardId: number, step: MergeStep, detail: string | null): void {
    updateEntry(this.ctx.db, cardId, { step, detail });
    this.changed(cardId);
  }

  private note(cardId: number, bodyMd: string): void {
    try {
      this.ctx.service.addComment(cardId, { author: 'system', bodyMd });
    } catch {
      /* the card may have been deleted */
    }
  }

  /** The card this one depends on while that card is not done (card #124); null when nothing holds it back. */
  private blocker(cardId: number): BaseCardRef | null {
    try {
      const base = this.ctx.service.getCard(cardId).baseCard;
      return base && base.status !== 'done' ? base : null;
    } catch {
      return null;
    }
  }

  /** One card at a time per repository: this loop is the only worker of its repository. */
  private async pump(repo: string): Promise<void> {
    if (this.closed || this.working.has(repo)) return;
    this.working.add(repo);
    try {
      for (;;) {
        if (this.closed) return;
        const entries = listEntries(this.ctx.db).filter((e) => e.repo === repo);
        // The first card that is not waiting for the card it depends on; the others say what they wait for.
        let next: (typeof entries)[number] | undefined;
        for (const e of entries) {
          const blocker = this.blocker(e.cardId);
          if (!blocker) {
            next ??= e;
            continue;
          }
          const detail = `Esperando o card #${blocker.id} ser concluído (mesclado)`;
          if (e.detail !== detail) {
            updateEntry(this.ctx.db, e.cardId, { detail });
            this.changed(e.cardId);
          }
        }
        if (!next) return;
        await this.process(next.cardId);
      }
    } finally {
      this.working.delete(repo);
    }
  }

  // ---------- cards that depend on a card (card #124) ----------

  /** A card is done: the queue looks at who was waiting for it, and brings the others up to date with the base. */
  private async onCardDone(cardId: number): Promise<void> {
    if (this.closed) return;
    for (const repo of new Set(listEntries(this.ctx.db).map((e) => e.repo))) void this.pump(repo);
    let dependents: Card[];
    try {
      dependents = this.ctx.service.dependentsOf(cardId);
    } catch {
      return;
    }
    for (const dep of dependents) {
      if (this.closed) return;
      try {
        await this.updateDependent(dep, cardId);
      } catch (err) {
        this.note(dep.id, `Não consegui atualizar este card com a base depois que o #${cardId} foi concluído: ${(err as Error).message}`);
      }
    }
  }

  /**
   * `git merge origin/<base>` into a dependent that is not in the queue (the ones in it get the same merge
   * as their first step). Leaves alone what is running, queued, done or without a worktree; a conflict sends
   * a card in "Em revisão" back to the agent, and is only told on any other card.
   */
  private async updateDependent(card: Card, baseId: number): Promise<void> {
    const { service, db, config } = this.ctx;
    if (card.status === 'done' || hasEntry(db, card.id)) return;
    const wt = card.worktreePath;
    const branch = card.branch;
    if (!wt || !branch || !fs.existsSync(wt)) return;
    if (service.hasRunningExecution(card.id)) return;
    const repo = mainCheckout(wt);
    if (!repo || samePath(repo, wt)) return;
    const app = card.appId ? service.listApps(true).find((a) => a.id === card.appId) : null;
    const effective = configForApp(config, app);
    if (isProtected(branch, protectedBranchList(effective.protectedBranches))) return;
    const fetched = await this.git(repo, ['fetch', '--quiet', 'origin']);
    if (fetched.code !== 0) throw new Error(`git fetch falhou:${fence(text(fetched))}`);
    const base = await this.baseOf(repo, card.baseBranch || config.defaultBaseBranch);
    if (!base) throw new Error('não achei a branch base no `origin`');
    const ref = `refs/remotes/origin/${base}`;
    if (await this.isAncestor(wt, ref, 'HEAD')) return;
    const status = await this.git(wt, ['status', '--porcelain']);
    if (status.code !== 0 || status.stdout.trim()) {
      this.note(card.id, `O card #${baseId} foi concluído, mas o worktree tem alterações não commitadas, então não o atualizei com \`origin/${base}\`. A fila faz isso ao aprovar o card.`);
      return;
    }
    const merge = await this.git(wt, ['merge', '--no-edit', '-m', `Merge origin/${base} into ${branch}`, ref], await this.identity(wt));
    if (merge.code === 0) {
      service.recordEvent(card.id, 'base_merged', { baseCardId: baseId, base }, 'system');
      this.note(card.id, `O card #${baseId}, de que este depende, foi concluído: a branch \`${branch}\` recebeu \`git merge origin/${base}\` (merge commit, sem rebase).`);
      this.changed(card.id);
      return;
    }
    const conflicts = (await this.git(wt, ['diff', '--name-only', '--diff-filter=U'])).stdout.split('\n').filter(Boolean);
    await this.git(wt, ['merge', '--abort']);
    if (!conflicts.length) throw new Error(`\`git merge origin/${base}\` falhou sem conflito de arquivos:${fence(text(merge))}`);
    const out: Outcome = {
      kind: 'agent',
      task: `Resolver conflito com a ${base}`,
      why: `o card #${baseId}, de que este depende, foi concluído e o merge de \`origin/${base}\` na branch deu conflito em ${conflicts.map((f) => `\`${f}\``).join(', ')}`,
      instructions: `No worktree do card, rode \`git merge origin/${base}\`, resolva os conflitos mantendo a intenção das duas mudanças, rode o check do projeto, faça o commit do merge e entregue de novo com card_submit_for_review. Marque o item do checklist ao terminar. A fila abortou o merge: o worktree está limpo.`,
      log: text(merge),
    };
    if (card.status === 'review') {
      this.settle(card.id, out);
      return;
    }
    this.note(card.id, `O card #${baseId}, de que este depende, foi concluído, mas \`git merge origin/${base}\` deu conflito em ${conflicts.map((f) => `\`${f}\``).join(', ')}. Nada foi alterado no worktree; resolva o conflito antes de entregar o card.`);
  }

  private async process(cardId: number): Promise<void> {
    const { db } = this.ctx;
    updateEntry(db, cardId, { state: 'running', startedAt: nowIso(), step: 'sync', detail: null, cancelRequested: false });
    this.changed(cardId);
    let outcome: Outcome;
    try {
      outcome = await this.pipeline(cardId);
    } catch (err) {
      outcome = toUser(`Erro inesperado na fila de merge: ${(err as Error).message}`);
    }
    if (outcome.kind === 'shutdown') return;
    try {
      this.settle(cardId, outcome);
    } catch (err) {
      // The card vanished or refused the move: the queue must not stay stuck on it.
      deleteEntry(db, cardId);
      console.warn(`Fila de merge: não consegui encerrar o card #${cardId}: ${(err as Error).message}`);
    }
  }

  // ---------- the end of a card's turn ----------

  private settle(cardId: number, out: Outcome): void {
    const { service, db } = this.ctx;
    const manual = getEntry(db, cardId)?.manual ?? false;
    const review = service.getCard(cardId).status === 'review';
    const stays = manual ? '' : '\n\nO card continua em "Em revisão". Aprove de novo quando estiver resolvido.';
    // A merge asked by the button only sends work back to the agent for a card waiting for review.
    if (manual && !review && out.kind === 'agent') out = toUser(`Não fiz o merge: ${out.why}.${out.log ? fence(out.log) : ''}`);
    switch (out.kind) {
      case 'done': {
        deleteEntry(db, cardId);
        service.recordEvent(cardId, 'merge_done', { merged: out.merged }, 'system');
        if (manual) {
          this.note(cardId, ['**Merge concluído.**', ...out.notes].join('\n\n'));
          this.changed(cardId);
          return;
        }
        // The approval was the user's: the card goes to "Concluída" with that authority (the Board never moves a card there on its own).
        // Before the closing note: a comment on the card would tell the clean-up of card #121 it may run again.
        service.moveCard(cardId, { status: 'done', reason: out.merged ? 'mesclado pela fila de merge' : 'aprovado (nada a mesclar)' }, 'user');
        this.note(cardId, ['**Fila de merge concluída.**', ...out.notes].join('\n\n'));
        return;
      }
      case 'agent': {
        deleteEntry(db, cardId);
        const prompt = `A fila de merge devolveu o card: ${out.why}.\n\nTarefa: **${out.task}**.\n\n${out.instructions}${out.log ? fence(out.log) : ''}`;
        this.note(cardId, `**Fila de merge: ${out.why}.** O card voltou para o agente com a tarefa "${out.task}".${out.log ? fence(out.log) : ''}`);
        const open = service.getCardDetail(cardId).checklist.some((i) => !i.done && i.text === out.task);
        if (!open) service.addChecklistItem(cardId, out.task, 'system');
        service.recordEvent(cardId, 'merge_returned', { task: out.task }, 'system');
        service.setNextPrompt(cardId, prompt, 'merge');
        service.moveCard(cardId, { status: 'ready', reason: `fila de merge: ${out.task}` }, 'system');
        this.ctx.runner?.nudge();
        return;
      }
      case 'user': {
        deleteEntry(db, cardId);
        service.recordEvent(cardId, 'merge_failed', {}, 'system');
        this.note(cardId, `**Fila de merge parada.** ${out.bodyMd}${stays}`);
        this.changed(cardId);
        return;
      }
      case 'cancelled': {
        deleteEntry(db, cardId);
        service.recordEvent(cardId, 'merge_cancelled', {}, 'user');
        this.note(cardId, `A fila de merge foi cancelada por você.${manual ? '' : ' O card continua em "Em revisão".'}`);
        this.changed(cardId);
        return;
      }
      case 'shutdown':
        return;
    }
  }

  // ---------- git and gh ----------

  private git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<ExecResult> {
    return this.exec('git', args, cwd, { env, timeoutMs: NET_TIMEOUT_MS });
  }

  private gh(cwd: string, args: string[]): Promise<ExecResult> {
    return this.exec('gh', args, cwd, { timeoutMs: NET_TIMEOUT_MS });
  }

  /** The Board commits the merge with the user's git identity; a machine without one still gets a commit. */
  private async identity(cwd: string): Promise<NodeJS.ProcessEnv> {
    const env: NodeJS.ProcessEnv = {};
    const name = await this.git(cwd, ['config', 'user.name']);
    const email = await this.git(cwd, ['config', 'user.email']);
    if (!name.stdout.trim()) env.GIT_AUTHOR_NAME = env.GIT_COMMITTER_NAME = PRODUCT_NAME;
    if (!email.stdout.trim()) env.GIT_AUTHOR_EMAIL = env.GIT_COMMITTER_EMAIL = 'dexm@localhost';
    return env;
  }

  private async isAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean> {
    return (await this.git(cwd, ['merge-base', '--is-ancestor', ancestor, descendant])).code === 0;
  }

  /** The newest PR of the card's branch: an open one first, else a merged one. */
  private async findPr(r: Run): Promise<PullRequest | null> {
    const res = await this.gh(r.repo, ['pr', 'list', '--repo', r.slug, '--head', r.branch, '--state', 'all', '--json', 'url,state,isDraft', '--limit', '20']);
    if (res.code !== 0) throw new Error(`gh pr list falhou:${fence(text(res))}`);
    let list: { url?: string; state?: string; isDraft?: boolean }[];
    try {
      list = JSON.parse(res.stdout.trim() || '[]');
    } catch {
      throw new Error(`gh pr list devolveu algo que não é JSON:${fence(text(res))}`);
    }
    const prs = list
      .filter((p) => p.url && (p.state === 'OPEN' || p.state === 'MERGED'))
      .map((p) => ({ url: p.url as string, state: p.state as 'OPEN' | 'MERGED', isDraft: !!p.isDraft }));
    return prs.find((p) => p.state === 'OPEN') ?? prs.find((p) => p.state === 'MERGED') ?? null;
  }

  // ---------- the pipeline ----------

  private async pipeline(cardId: number): Promise<Outcome> {
    const { service, config } = this.ctx;
    const card = service.getCard(cardId);
    const entry = getEntry(this.ctx.db, cardId);
    if (!entry) return { kind: 'cancelled' };
    const wt = card.worktreePath;
    const branch = card.branch;
    if (!wt || !branch || !fs.existsSync(wt)) return toUser('O worktree do card não existe mais, então não há o que mesclar.');
    if (entry.manual ? card.status === 'running' || card.status === 'ready' : card.status !== 'review') return toUser(`O card não está mais em "Em revisão" (está em "${card.status}").`);
    if (service.hasRunningExecution(cardId)) return toUser('O agente está executando este card agora.');
    const app = card.appId ? service.listApps(true).find((a) => a.id === card.appId) : null;
    const effective = configForApp(config, app);

    const origin = await this.git(entry.repo, ['config', '--get', 'remote.origin.url']);
    const slug = githubSlug(origin.stdout.trim());
    if (!slug) return toUser('O `origin` do repositório não é do GitHub, então não há PR para abrir.');
    const protectedList = protectedBranchList(effective.protectedBranches);
    if (isProtected(branch, protectedList)) return toUser(`A branch \`${branch}\` é protegida (${protectedList.join(', ')}): a fila nunca a envia.`);

    const fetched = await this.git(entry.repo, ['fetch', '--quiet', 'origin']);
    if (fetched.code !== 0) return toUser(`Não consegui atualizar o \`origin\` (git fetch):${fence(text(fetched))}`);
    const base = await this.baseOf(entry.repo, card.baseBranch || config.defaultBaseBranch);
    if (!base) return toUser('Não achei a branch base no `origin` (nem a do card, nem a padrão do repositório).');
    if (branch === base) return toUser(`A branch do card (\`${branch}\`) é a própria base.`);
    if (isProtected(branch, [base])) return toUser(`A branch \`${branch}\` é a base: a fila nunca a envia.`);

    const run: Run = { cardId, wt, branch, repo: entry.repo, slug, base, ref: `refs/remotes/origin/${base}`, protectedList, prUrl: entry.prUrl };

    // A repeated approval, or a restart after the merge: the code is already on the base, only the rest is left.
    let known: PullRequest | null;
    try {
      known = await this.findPr(run);
    } catch (err) {
      return toUser(`Não consegui consultar os PRs do GitHub (\`gh\`):${fence((err as Error).message)}\nConfira se o \`gh\` está instalado e autenticado (\`gh auth status\`).`);
    }
    if (known?.state === 'MERGED' && (await this.isAncestor(run.repo, `refs/heads/${branch}`, run.ref))) {
      updateEntry(this.ctx.db, cardId, { prUrl: known.url });
      return this.afterMerge(run, [`O PR ${known.url} já estava mesclado em \`${base}\`.`]);
    }

    for (let pass = 1; pass <= MAX_PASSES; pass++) {
      updateEntry(this.ctx.db, cardId, { attempt: pass });
      const steps: (() => Promise<Pass>)[] = [() => this.stepSync(run), () => this.stepCheck(run), () => this.stepPush(run), () => this.stepCi(run), () => this.stepMerge(run)];
      let again: string | null = null;
      for (const step of steps) {
        if (this.closed) return { kind: 'shutdown' };
        if (this.cancelled(cardId)) return { kind: 'cancelled' };
        const res = await step();
        if (!res) continue;
        if (res.kind === 'again') {
          again = res.why;
          break;
        }
        return res;
      }
      if (again === null) {
        if (this.closed) return { kind: 'shutdown' };
        if (this.cancelled(cardId)) return { kind: 'cancelled' };
        return this.afterMerge(run, [`PR ${run.prUrl ?? ''} mesclado em \`${base}\` com merge commit, feito pelo Board.`]);
      }
      this.note(cardId, `${again} A fila atualiza o card de novo (passada ${pass + 1} de ${MAX_PASSES}).`);
    }
    return toUser(`A \`${base}\` mudou ${MAX_PASSES} vezes enquanto o card esperava o CI. Aprove de novo para a fila tentar outra vez.`);
  }

  /** origin's branch the PR targets. */
  private baseOf(repo: string, wanted: string): Promise<string | null> {
    return originBase(this.exec, repo, wanted);
  }

  // 1. bring the branch up to date with the base

  private async stepSync(r: Run): Promise<Pass> {
    this.setStep(r.cardId, 'sync', `Atualizando a branch com origin/${r.base}`);
    const status = await this.git(r.wt, ['status', '--porcelain']);
    if (status.code !== 0) return toUser(`Não consegui ler o estado do worktree:${fence(text(status))}`);
    if (status.stdout.trim()) {
      return {
        kind: 'agent',
        task: 'Commitar as alterações pendentes antes do merge',
        why: 'o worktree tem alterações não commitadas',
        instructions: 'Faça o commit do que deve ir (ou descarte o que não deve), confirme que o check passa e entregue de novo com card_submit_for_review.',
        log: status.stdout,
      };
    }
    const ahead = await this.git(r.wt, ['rev-list', '--count', `${r.ref}..HEAD`]);
    if (ahead.code === 0 && Number(ahead.stdout.trim()) === 0) {
      return { kind: 'done', merged: false, notes: [`A branch \`${r.branch}\` não tem commits além de \`origin/${r.base}\`: não havia o que mesclar.`] };
    }
    if (await this.isAncestor(r.wt, r.ref, 'HEAD')) {
      this.setStep(r.cardId, 'sync', `A branch já contém origin/${r.base}`);
      return null;
    }
    const merge = await this.git(r.wt, ['merge', '--no-edit', '-m', `Merge origin/${r.base} into ${r.branch}`, r.ref], await this.identity(r.wt));
    if (merge.code === 0) {
      this.note(r.cardId, `A branch \`${r.branch}\` foi atualizada com \`origin/${r.base}\` (merge commit, sem rebase).`);
      return null;
    }
    const conflicts = (await this.git(r.wt, ['diff', '--name-only', '--diff-filter=U'])).stdout.split('\n').filter(Boolean);
    await this.git(r.wt, ['merge', '--abort']);
    if (!conflicts.length) return toUser(`\`git merge origin/${r.base}\` falhou sem conflito de arquivos:${fence(text(merge))}`);
    return {
      kind: 'agent',
      task: `Resolver conflito com a ${r.base}`,
      why: `o merge de \`origin/${r.base}\` na branch deu conflito em ${conflicts.map((f) => `\`${f}\``).join(', ')}`,
      instructions: `No worktree do card, rode \`git merge origin/${r.base}\`, resolva os conflitos mantendo a intenção das duas mudanças, rode o check do projeto, faça o commit do merge e entregue de novo com card_submit_for_review. Marque o item do checklist ao terminar. A fila abortou o merge: o worktree está limpo.`,
      log: text(merge),
    };
  }

  // 2. the project's check, on the branch brought up to date

  private async stepCheck(r: Run): Promise<Pass> {
    const project = this.ctx.project;
    if (!project) return null;
    this.setStep(r.cardId, 'check', 'Rodando o check do projeto');
    const res = await project.check(r.cardId, { merge: true });
    if (res.ok) return null;
    if (res.busy) return toUser(res.message ?? 'O check deste card já está rodando.');
    return {
      kind: 'agent',
      task: `Corrigir o check depois de atualizar com a ${r.base}`,
      why: `o check do projeto falhou com a branch atualizada com \`origin/${r.base}\``,
      instructions: `A branch já contém o merge de \`origin/${r.base}\`. Corrija o que quebrou (o conflito de intenção pode estar no que veio da ${r.base}), rode o check, faça o commit e entregue de novo com card_submit_for_review. Marque o item do checklist ao terminar.`,
      log: res.message ?? '',
    };
  }

  // 3. push of the branch and the PR

  private async stepPush(r: Run): Promise<Pass> {
    const { service } = this.ctx;
    this.setStep(r.cardId, 'push', 'Enviando a branch para o origin');
    // From the main checkout: the Board's own push, not an agent's, so the card's push lock does not apply. Never forced.
    const push = await this.git(r.repo, ['-c', `http.postBuffer=${PUSH_BUFFER_BYTES}`, 'push', '--quiet', 'origin', `refs/heads/${r.branch}:refs/heads/${r.branch}`]);
    if (push.code !== 0) return toUser(`O push de \`${r.branch}\` foi recusado (a fila nunca força):${fence(text(push))}`);

    this.setStep(r.cardId, 'push', 'Abrindo o PR');
    let pr: PullRequest | null;
    try {
      pr = await this.findPr(r);
    } catch (err) {
      return toUser(`Não consegui consultar os PRs do GitHub:${fence((err as Error).message)}`);
    }
    if (pr?.state === 'MERGED') pr = null; // a new pass after a merge that did not reach the base: a new PR
    let created = false;
    if (pr) {
      if (pr.isDraft) {
        const ready = await this.gh(r.repo, ['pr', 'ready', pr.url, '--repo', r.slug]);
        if (ready.code !== 0) return toUser(`O PR ${pr.url} não saiu do rascunho:${fence(text(ready))}`);
      }
    } else {
      const card = service.getCard(r.cardId);
      const summary = [...service.getCardDetail(r.cardId).executions].reverse().find((e) => e.summaryMd?.trim())?.summaryMd?.trim() ?? '';
      const body = [`Card #${card.id} do ${PRODUCT_NAME}.`, summary ? `\n${tail(summary, 6000)}` : '', '\nMesclado pela fila de merge do Board depois do check local e do CI.'].join('\n');
      const create = await this.gh(r.repo, ['pr', 'create', '--repo', r.slug, '--base', r.base, '--head', r.branch, '--title', `Card #${card.id}: ${card.title}`, '--body', body]);
      const url = /https?:\/\/\S+/.exec(create.stdout)?.[0] ?? null;
      if (create.code !== 0 || !url) return toUser(`Não consegui abrir o PR de \`${r.branch}\` para \`${r.base}\`:${fence(text(create))}`);
      pr = { url, state: 'OPEN', isDraft: false };
      created = true;
    }
    r.prUrl = pr.url;
    updateEntry(this.ctx.db, r.cardId, { prUrl: pr.url });
    try {
      service.addLink(r.cardId, { kind: 'pr', value: pr.url, title: 'PR da fila de merge' }, 'system');
    } catch {
      /* the card may have been deleted */
    }
    service.recordEvent(r.cardId, 'merge_pr', { url: pr.url, created }, 'system');
    this.note(r.cardId, `${created ? 'PR aberto' : 'PR já existente, pronto para revisão'}: ${pr.url}`);
    return null;
  }

  // 4. wait for the CI

  private async stepCi(r: Run): Promise<Pass> {
    const url = r.prUrl as string;
    const started = Date.now();
    let lastDetail = '';
    let errors = 0;
    this.setStep(r.cardId, 'ci', 'Esperando o CI do PR');
    for (;;) {
      if (this.closed) return { kind: 'shutdown' };
      if (this.cancelled(r.cardId)) return { kind: 'cancelled' };
      const res = await this.gh(r.repo, ['pr', 'checks', url, '--repo', r.slug, '--json', 'name,bucket,state,link']);
      let checks = parseChecks(res.stdout);
      if (!checks && /no checks reported/i.test(text(res))) checks = [];
      if (!checks) {
        if (++errors >= 3) return toUser(`Não consegui ler os checks do PR ${url}:${fence(text(res))}`);
      } else {
        errors = 0;
        const failed = checks.filter((c) => c.bucket === 'fail');
        const pending = checks.filter((c) => c.bucket === 'pending');
        const passed = checks.filter((c) => c.bucket === 'pass' || c.bucket === 'skipping');
        if (failed.length) return this.ciFailed(r, url, failed);
        if (!checks.length && Date.now() - started >= this.o.ciGraceMs) {
          this.note(r.cardId, `O PR não tem checks de CI (nenhum apareceu em ${Math.round(this.o.ciGraceMs / 1000)}s): segui só com o check local.`);
          return null;
        }
        if (checks.length && !pending.length) {
          this.note(r.cardId, `CI verde: ${passed.length} check(s) passaram.`);
          return null;
        }
        const detail = checks.length ? `Esperando o CI: ${passed.length} de ${checks.length} checks passaram` : 'Esperando o CI registrar os checks';
        if (detail !== lastDetail) {
          lastDetail = detail;
          this.setStep(r.cardId, 'ci', detail);
        }
      }
      if (Date.now() - started >= this.o.ciTimeoutMs) {
        return toUser(`O CI do PR ${url} não terminou em ${Math.round(this.o.ciTimeoutMs / 60_000)} min. O PR continua aberto.`);
      }
      await sleep(this.o.ciPollMs);
    }
  }

  private async ciFailed(r: Run, url: string, failed: CheckLine[]): Promise<Outcome> {
    const lines = failed.map((c) => `- ${c.name}${c.link ? `: ${c.link}` : ''}`).join('\n');
    let log = '';
    for (const c of failed.slice(0, 2)) {
      const runId = /\/actions\/runs\/(\d+)/.exec(c.link)?.[1];
      if (!runId) continue;
      const res = await this.gh(r.repo, ['run', 'view', runId, '--repo', r.slug, '--log-failed']);
      if (res.code === 0 && res.stdout.trim()) log += `${log ? '\n\n' : ''}## ${c.name}\n${tail(res.stdout.trim(), 1800)}`;
    }
    return {
      kind: 'agent',
      task: 'Corrigir o CI do PR',
      why: `o CI do PR ${url} falhou`,
      instructions: `Checks que falharam:\n${lines}\n\nReproduza o erro no worktree, corrija, rode o check do projeto, faça o commit e entregue de novo com card_submit_for_review (a fila atualiza a branch com a ${r.base} e o PR de novo). Marque o item do checklist ao terminar.`,
      log,
    };
  }

  // 5. merge the PR, from this code

  private async stepMerge(r: Run): Promise<Pass> {
    const url = r.prUrl as string;
    this.setStep(r.cardId, 'merge', `Conferindo se a ${r.base} andou`);
    const fetched = await this.git(r.repo, ['fetch', '--quiet', 'origin']);
    if (fetched.code !== 0) return toUser(`Não consegui atualizar o \`origin\` antes do merge:${fence(text(fetched))}`);
    if (!(await this.isAncestor(r.wt, r.ref, 'HEAD'))) return { kind: 'again', why: `A \`${r.base}\` andou enquanto o card esperava.` };
    const sha = (await this.git(r.wt, ['rev-parse', 'HEAD'])).stdout.trim();
    this.setStep(r.cardId, 'merge', 'Fazendo o merge do PR (merge commit)');
    let last: ExecResult | null = null;
    for (let attempt = 1; attempt <= MERGE_ATTEMPTS; attempt++) {
      // `gh pr merge --merge`: the Board's own call. Agents have their own, narrower permission (bin/merge-guard.mjs).
      last = await this.gh(r.repo, ['pr', 'merge', url, '--repo', r.slug, '--merge', '--match-head-commit', sha]);
      if (last.code === 0) {
        this.ctx.service.recordEvent(r.cardId, 'merge_merged', { url, head: sha }, 'system');
        return null;
      }
      if (attempt < MERGE_ATTEMPTS) await sleep(this.o.mergeRetryMs);
    }
    // GitHub refused: the base may have moved in between (another push), which a new pass fixes.
    await this.git(r.repo, ['fetch', '--quiet', 'origin']);
    if (!(await this.isAncestor(r.wt, r.ref, 'HEAD'))) return { kind: 'again', why: `O GitHub recusou o merge porque a \`${r.base}\` andou.` };
    return toUser(`O GitHub não aceitou o merge do PR ${url} (${MERGE_ATTEMPTS} tentativas):${fence(last ? text(last) : '')}`);
  }

  // 6. and 7. after the merge: ship, clean-up

  private async afterMerge(r: Run, notes: string[]): Promise<Outcome> {
    // The card's branch follows the base, which now holds the merge commit, so `ship` runs on what was merged.
    await this.git(r.repo, ['fetch', '--quiet', 'origin']);
    await this.git(r.wt, ['merge', '--ff-only', r.ref]);

    const project = this.ctx.project;
    const card = this.ctx.service.getCard(r.cardId);
    const manual = getEntry(this.ctx.db, r.cardId)?.manual ?? false;
    // Merged by the button before the approval of a project with the queue on: the approval runs `ship` and the clean-up.
    if (manual && card.status === 'review' && this.plan(card).kind === 'queue') {
      return { kind: 'done', merged: true, notes: [...notes, 'O `ship` e a limpeza rodam quando você aprovar o card.'] };
    }
    if (project) {
      this.setStep(r.cardId, 'ship', 'Rodando o ship do projeto');
      const shipped = await project.ship(r.cardId);
      if (shipped.text) this.note(r.cardId, shipped.text);
      if (!shipped.ok) {
        return toUser(`O PR foi mesclado em \`${r.base}\`, mas o \`ship\` falhou.\n\nO código já está na base e nada foi desfeito. Resolva e aprove (ou peça o merge) de novo: a fila vê o PR mesclado e vai direto ao ship.`);
      }
      // A card merged by the button and not done yet keeps its worktree: more work may come.
      if (!manual || card.status === 'done') {
        this.setStep(r.cardId, 'cleanup', 'Limpando o worktree e a branch');
        await project.cleanup(r.cardId);
      }
    }
    return { kind: 'done', merged: true, notes };
  }
}
