import fs from 'node:fs';
import path from 'node:path';
import { expandHome } from '../config.js';
import type { AppContext } from '../context.js';
import { samePath } from '../publish/git.js';
import type { Card } from '../shared/domain.js';
import { listWorktrees, mainCheckout } from './lifecycle.js';

/**
 * Worktrees the agent made by itself (card #188). A card with no "Repositório" runs in the workspace,
 * and its prompt tells the agent to work in a worktree on a `cb/<id>-*` branch. The Board did not
 * create it, so the card had no worktree, no branch status and no merge button. Here the Board finds
 * it and records repository, branch and worktree on the card, as for one the runner prepared.
 */

/** Slack around a run for the clock and for a process that outlives its row a little. */
const RUN_SLACK_MS = 60_000;

export interface FoundWorktree {
  cardId: number;
  /** Main checkout of the repository. */
  repo: string;
  path: string;
  branch: string;
  createdMs: number;
}

/** When the worktree was added: git writes its `commondir` file once, at creation. Null when unknown. */
function createdAt(worktree: string): number | null {
  try {
    const link = /^gitdir: (.+)$/m.exec(fs.readFileSync(path.join(worktree, '.git'), 'utf8'));
    return link ? fs.statSync(path.join(path.resolve(worktree, link[1].trim()), 'commondir')).mtimeMs : null;
  } catch {
    return null;
  }
}

/** Main checkouts the agents may have worked in: of the projects, of the cards, and in the workspace folder. */
function knownRepos(ctx: AppContext): string[] {
  const dirs = new Set<string>();
  for (const app of ctx.service.listApps(true)) if (app.path) dirs.add(path.resolve(expandHome(app.path)));
  const rows = ctx.db.prepare("SELECT DISTINCT repo_path FROM cards WHERE repo_path IS NOT NULL AND repo_path != ''").all() as { repo_path: string }[];
  for (const r of rows) dirs.add(path.resolve(expandHome(r.repo_path)));
  if (ctx.config.workspaceDir) {
    const root = path.resolve(expandHome(ctx.config.workspaceDir));
    try {
      // Only repositories that have worktrees, so the other folders cost no git process.
      for (const name of fs.readdirSync(root)) if (fs.existsSync(path.join(root, name, '.git', 'worktrees'))) dirs.add(path.join(root, name));
    } catch {
      /* no such folder: the projects' and cards' repositories still count */
    }
  }
  const repos = new Set<string>();
  for (const d of dirs) {
    const m = mainCheckout(d);
    if (m) repos.add(path.resolve(m));
  }
  return [...repos];
}

/** Every worktree on a `cb/<id>-*` branch, by card. The main checkout never counts. */
export function findWorktrees(ctx: AppContext): Map<number, FoundWorktree[]> {
  const found = new Map<number, FoundWorktree[]>();
  for (const repo of knownRepos(ctx)) {
    const [, ...worktrees] = listWorktrees(repo);
    for (const wt of worktrees) {
      const id = Number(/^cb\/(\d+)-/.exec(wt.branch ?? '')?.[1] ?? 0);
      const createdMs = id ? createdAt(wt.path) : null;
      if (!id || createdMs === null) continue;
      const list = found.get(id) ?? [];
      list.push({ cardId: id, repo, path: path.resolve(wt.path), branch: wt.branch as string, createdMs });
      found.set(id, list);
    }
  }
  return found;
}

/**
 * The worktree that is the card's, or null. Only one added during a run of this very card counts: the
 * number in the branch alone could come from another Board that shares the repository. The card's own
 * repository decides when it is set; else the project's comes first, then the most recent one.
 */
export function pickWorktree(ctx: AppContext, card: Card, found: FoundWorktree[]): FoundWorktree | null {
  const runs = ctx.db.prepare('SELECT started_at, ended_at FROM executions WHERE card_id = ?').all(card.id) as { started_at: string; ended_at: string | null }[];
  const duringRun = (ms: number) =>
    runs.some((r) => ms >= Date.parse(r.started_at) - RUN_SLACK_MS && ms <= (r.ended_at ? Date.parse(r.ended_at) : Date.now()) + RUN_SLACK_MS);
  const main = (dir: string | null | undefined) => (dir ? mainCheckout(path.resolve(expandHome(dir))) : null);
  let list = found.filter((f) => duringRun(f.createdMs) && (!card.branch || card.branch === f.branch));
  if (!list.length) return null;
  if (card.repoPath) {
    const own = main(card.repoPath);
    list = own ? list.filter((f) => samePath(f.repo, own)) : [];
  } else {
    const project = main(card.appId ? ctx.service.listApps(true).find((a) => a.id === card.appId)?.path : null);
    const inProject = project ? list.filter((f) => samePath(f.repo, project)) : [];
    if (inProject.length) list = inProject;
    else if (project) {
      // Recording the Board's own repository makes the card publish itself (autoPublish): never for a
      // card of another project.
      const self = ctx.publisher?.selfRepo?.();
      if (self) list = list.filter((f) => !samePath(f.repo, self));
    }
  }
  return list.sort((a, b) => b.createdMs - a.createdMs)[0] ?? null;
}

function adopt(ctx: AppContext, card: Card, found: FoundWorktree[]): FoundWorktree | null {
  if (card.worktreePath) return null;
  const wt = pickWorktree(ctx, card, found);
  if (!wt) return null;
  // updated_at stays: the card itself did not change, and old cards must not look recent.
  ctx.db.prepare("UPDATE cards SET repo_path = COALESCE(NULLIF(repo_path, ''), ?), branch = ?, worktree_path = ? WHERE id = ?").run(wt.repo, wt.branch, wt.path, card.id);
  // Before the message: the lifecycle reads this event to leave a card adopted after its end alone.
  ctx.service.recordEvent(card.id, 'worktree_adopted', { repo: wt.repo, branch: wt.branch, worktreePath: wt.path }, 'system');
  ctx.bus.publish({ type: 'card.changed', cardId: card.id, data: {} });
  return wt;
}

/** At the end of a run: records the worktree the agent made, when the card has none. */
export function adoptWorktree(ctx: AppContext, cardId: number): FoundWorktree | null {
  try {
    const card = ctx.service.getCard(cardId);
    if (card.worktreePath) return null;
    return adopt(ctx, card, findWorktrees(ctx).get(cardId) ?? []);
  } catch (err) {
    console.warn(`Worktree do card #${cardId}: ${(err as Error).message}`);
    return null;
  }
}

/** At start: the cards from before this rule, and the runs that ended with the Board closed. */
export function adoptMissing(ctx: AppContext): FoundWorktree[] {
  const adopted: FoundWorktree[] = [];
  try {
    const found = findWorktrees(ctx);
    for (const card of ctx.service.listCards()) {
      const list = found.get(card.id);
      // A run still going records its own at the end.
      if (!list || card.worktreePath || ctx.service.hasRunningExecution(card.id)) continue;
      const wt = adopt(ctx, card, list);
      if (wt) adopted.push(wt);
    }
  } catch (err) {
    console.warn(`Busca de worktrees sem registro: ${(err as Error).message}`);
  }
  if (adopted.length) console.log(`Worktrees registradas nos cards: ${adopted.map((w) => `#${w.cardId}`).join(', ')}.`);
  return adopted;
}
