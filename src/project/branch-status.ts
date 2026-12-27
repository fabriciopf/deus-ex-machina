import fs from 'node:fs';
import type { AppContext } from '../context.js';
import { githubSlug } from '../publish/mirror.js';
import { getEntry } from '../service/merge-store.js';
import type { BranchState, BranchStatus, Card } from '../shared/domain.js';
import { defaultExec, type Exec } from './merge-queue.js';

/**
 * Where the branch of a card's worktree stands against origin's base (card #178): what the icon on
 * the card shows and whether the "merge into main" button applies. Only worktrees of a GitHub
 * repository have one. Computed in the background and cached, so the board never waits for git.
 */

const FETCH_EVERY_MS = 5 * 60_000;
const REFRESH_EVERY_MS = 60_000;
/** Shortest gap between two background passes: the board reloads often while a run or a merge works. */
const MIN_GAP_MS = 5_000;
const GIT_TIMEOUT_MS = 60_000;

export class BranchStatusService {
  private cache = new Map<number, BranchStatus>();
  private fetched = new Map<string, number>();
  private running: Promise<void> | null = null;
  private lastRun = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private later: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(
    private ctx: AppContext,
    private exec: Exec = defaultExec,
  ) {}

  start(): void {
    this.timer = setInterval(() => void this.refresh(), REFRESH_EVERY_MS);
    this.timer.unref?.();
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    if (this.later) clearTimeout(this.later);
  }

  /** What the board shows now; asks for a new pass without waiting for it. */
  snapshot(): Record<number, BranchStatus> {
    this.request();
    return Object.fromEntries(this.cache);
  }

  private request(): void {
    if (this.closed || this.running || this.later) return;
    const wait = this.lastRun + MIN_GAP_MS - Date.now();
    if (wait <= 0) return void this.refresh();
    this.later = setTimeout(() => {
      this.later = null;
      void this.refresh();
    }, wait);
    this.later.unref?.();
  }

  /** One pass over every card with a worktree; tells the screens only when something changed. */
  refresh(): Promise<void> {
    this.running ??= this.pass().finally(() => {
      this.running = null;
      this.lastRun = Date.now();
    });
    return this.running;
  }

  private async pass(): Promise<void> {
    let changed = false;
    const seen = new Set<number>();
    for (const card of this.ctx.service.listCards()) {
      if (this.closed) return;
      if (!card.worktreePath || !card.branch) continue;
      seen.add(card.id);
      changed = (await this.update(card)).changed || changed;
    }
    for (const id of this.cache.keys()) {
      if (!seen.has(id)) changed = this.cache.delete(id) || changed;
    }
    if (changed && !this.closed) this.ctx.bus.publish({ type: 'branches.changed' });
  }

  /** The status of one card, computed now (the open card). */
  async one(cardId: number): Promise<BranchStatus | null> {
    return (await this.update(this.ctx.service.getCard(cardId))).status;
  }

  private async update(card: Card): Promise<{ status: BranchStatus | null; changed: boolean }> {
    let status: BranchStatus | null = null;
    try {
      status = await this.compute(card);
    } catch {
      /* a repository in a strange state has no icon; the next pass tries again */
    }
    const before = this.cache.get(card.id);
    if (status) this.cache.set(card.id, status);
    else this.cache.delete(card.id);
    return { status, changed: JSON.stringify(before ?? null) !== JSON.stringify(status) };
  }

  private git(cwd: string, args: string[]) {
    return this.exec('git', args, cwd, { timeoutMs: GIT_TIMEOUT_MS });
  }

  private async compute(card: Card): Promise<BranchStatus | null> {
    const wt = card.worktreePath;
    if (!wt || !card.branch || !fs.existsSync(wt)) return null;
    const origin = await this.git(wt, ['config', '--get', 'remote.origin.url']);
    if (!githubSlug(origin.stdout.trim())) return null;
    await this.fetch(wt);
    const base = await originBase(this.exec, wt, card.baseBranch || this.ctx.config.defaultBaseBranch);
    if (!base || base === card.branch) return null;
    const ref = `refs/remotes/origin/${base}`;
    const counts = await this.git(wt, ['rev-list', '--left-right', '--count', `${ref}...HEAD`]);
    if (counts.code !== 0) return null;
    const [behind, ahead] = counts.stdout.trim().split(/\s+/).map(Number);
    const porcelain = await this.git(wt, ['status', '--porcelain']);
    const dirty = porcelain.code === 0 && !!porcelain.stdout.trim();
    const conflict = ahead > 0 && behind > 0 && (await this.conflicts(wt, ref));
    let state: BranchState;
    if (conflict) state = 'conflict';
    else if (dirty) state = 'dirty';
    else if (ahead > 0) state = behind > 0 ? 'behind' : 'ready';
    else state = this.ctx.service.hasEvent(card.id, 'merge_merged') || (await this.mergedByCommit(wt, ref)) ? 'merged' : 'empty';
    return { state, base, branch: card.branch, ahead, behind, dirty, blocked: this.blocked(card, ahead, dirty) };
  }

  /** Why the button cannot be used now; null when it can. */
  private blocked(card: Card, ahead: number, dirty: boolean): BranchStatus['blocked'] {
    if (getEntry(this.ctx.db, card.id)) return 'queued';
    if (card.status === 'running' || card.status === 'ready' || this.ctx.service.hasRunningExecution(card.id)) return 'running';
    if (card.baseCard && card.baseCard.status !== 'done') return 'depends';
    if (dirty) return 'dirty';
    if (ahead === 0) return 'nothing';
    return null;
  }

  private async fetch(wt: string): Promise<void> {
    const common = await this.git(wt, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    const repo = common.stdout.trim() || wt;
    if (Date.now() - (this.fetched.get(repo) ?? 0) < FETCH_EVERY_MS) return;
    this.fetched.set(repo, Date.now());
    await this.git(wt, ['fetch', '--quiet', 'origin']);
  }

  /** Whether merging the base into HEAD would conflict; nothing in the worktree is touched. */
  private async conflicts(wt: string, ref: string): Promise<boolean> {
    const modern = await this.git(wt, ['merge-tree', '--write-tree', 'HEAD', ref]);
    if (modern.code === 0) return false;
    if (modern.code === 1) return true;
    // git older than 2.38 has no --write-tree: the three-way form prints the conflict markers.
    const mergeBase = (await this.git(wt, ['merge-base', 'HEAD', ref])).stdout.trim();
    if (!mergeBase) return false;
    const old = await this.git(wt, ['merge-tree', mergeBase, 'HEAD', ref]);
    return /^\+<<<<<<< \.our$/m.test(old.stdout);
  }

  /** HEAD came into the base through a merge commit: it is in the base but not on its first-parent line. */
  private async mergedByCommit(wt: string, ref: string): Promise<boolean> {
    const head = (await this.git(wt, ['rev-parse', 'HEAD'])).stdout.trim();
    const line = await this.git(wt, ['rev-list', '--first-parent', '--parents', `HEAD..${ref}`]);
    if (line.code !== 0 || !line.stdout.trim()) return false;
    return !line.stdout.split('\n').some((l) => l.split(' ')[1] === head);
  }
}

/** origin's branch a card is compared with and merged into: its own base, else the repository's default. */
export async function originBase(exec: Exec, repo: string, wanted: string): Promise<string | null> {
  const has = async (name: string) => (await exec('git', ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${name}`], repo)).code === 0;
  if (wanted && (await has(wanted))) return wanted;
  const head = await exec('git', ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], repo);
  if (head.code === 0 && head.stdout.trim().startsWith('origin/')) return head.stdout.trim().slice('origin/'.length);
  for (const name of ['main', 'master']) if (await has(name)) return name;
  return null;
}
