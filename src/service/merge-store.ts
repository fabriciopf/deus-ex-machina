import { nowIso, type Db } from '../db/index.js';
import { MERGE_STEPS, type MergeQueueInfo, type MergeStep } from '../shared/domain.js';

/**
 * Storage of the merge queue (card #122): one row of `merge_queue` per approved card still on its way
 * to the base branch. The queue itself lives in `project/merge-queue.ts`; the board service reads
 * these rows to show each card's position and step, and to refuse moves that would break the queue.
 */

type Row = Record<string, any>;

export interface MergeEntry {
  cardId: number;
  /** Main checkout of the card's repository: the queue is one per repository. */
  repo: string;
  state: 'queued' | 'running';
  step: MergeStep | null;
  detail: string | null;
  prUrl: string | null;
  attempt: number;
  cancelRequested: boolean;
  /** Asked with the card's merge button (card #178): the merge does not approve the card. */
  manual: boolean;
  enqueuedAt: string;
  startedAt: string | null;
}

const toEntry = (r: Row): MergeEntry => ({
  cardId: r.card_id,
  repo: r.repo,
  state: r.state === 'running' ? 'running' : 'queued',
  step: (MERGE_STEPS as readonly string[]).includes(r.step) ? (r.step as MergeStep) : null,
  detail: r.detail ?? null,
  prUrl: r.pr_url ?? null,
  attempt: r.attempt ?? 1,
  cancelRequested: r.cancel_requested === 1,
  manual: r.manual === 1,
  enqueuedAt: r.enqueued_at,
  startedAt: r.started_at ?? null,
});

/** Every entry, the one being worked on first, then by arrival. */
export function listEntries(db: Db): MergeEntry[] {
  const rows = db
    .prepare("SELECT * FROM merge_queue ORDER BY CASE state WHEN 'running' THEN 0 ELSE 1 END, enqueued_at, card_id")
    .all() as Row[];
  return rows.map(toEntry);
}

export function getEntry(db: Db, cardId: number): MergeEntry | null {
  const r = db.prepare('SELECT * FROM merge_queue WHERE card_id = ?').get(cardId) as Row | undefined;
  return r ? toEntry(r) : null;
}

export function hasEntry(db: Db, cardId: number): boolean {
  return !!db.prepare('SELECT 1 FROM merge_queue WHERE card_id = ?').get(cardId);
}

export function insertEntry(db: Db, cardId: number, repo: string, manual = false): void {
  db.prepare("INSERT INTO merge_queue (card_id, repo, state, enqueued_at, manual) VALUES (?, ?, 'queued', ?, ?)").run(cardId, repo, nowIso(), manual ? 1 : 0);
}

export function updateEntry(
  db: Db,
  cardId: number,
  patch: Partial<Pick<MergeEntry, 'state' | 'step' | 'detail' | 'prUrl' | 'attempt' | 'cancelRequested' | 'startedAt'>>,
): void {
  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  const add = (column: string, value: string | number | null) => {
    sets.push(`${column} = ?`);
    params.push(value);
  };
  if (patch.state !== undefined) add('state', patch.state);
  if (patch.step !== undefined) add('step', patch.step);
  if (patch.detail !== undefined) add('detail', patch.detail);
  if (patch.prUrl !== undefined) add('pr_url', patch.prUrl);
  if (patch.attempt !== undefined) add('attempt', patch.attempt);
  if (patch.cancelRequested !== undefined) add('cancel_requested', patch.cancelRequested ? 1 : 0);
  if (patch.startedAt !== undefined) add('started_at', patch.startedAt);
  if (!sets.length) return;
  db.prepare(`UPDATE merge_queue SET ${sets.join(', ')} WHERE card_id = ?`).run(...params, cardId);
}

export function deleteEntry(db: Db, cardId: number): void {
  db.prepare('DELETE FROM merge_queue WHERE card_id = ?').run(cardId);
}

/** What the card and its tile show for every queued card: the position counts the cards of the same repository. */
export function allInfos(db: Db): Map<number, MergeQueueInfo> {
  const out = new Map<number, MergeQueueInfo>();
  const entries = listEntries(db);
  const perRepo = new Map<string, MergeEntry[]>();
  for (const e of entries) perRepo.set(e.repo, [...(perRepo.get(e.repo) ?? []), e]);
  for (const list of perRepo.values()) {
    list.forEach((e, i) =>
      out.set(e.cardId, {
        state: e.state,
        position: i + 1,
        total: list.length,
        step: e.step,
        detail: e.detail,
        prUrl: e.prUrl,
        attempt: e.attempt,
        cancelRequested: e.cancelRequested,
        manual: e.manual,
        since: e.enqueuedAt,
      }),
    );
  }
  return out;
}

export function infoOf(db: Db, cardId: number): MergeQueueInfo | null {
  return allInfos(db).get(cardId) ?? null;
}
