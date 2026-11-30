// Raw history of the board for the "Acompanhamento" view (card #408). The view computes the series in
// the viewer's local days (src/shared/flow.ts); the server only reads what the events already record.
import { nowIso, type Db } from '../db/index.js';
import type { Status } from '../shared/domain.js';
import type { FlowArchive, FlowCard, FlowHistory, FlowMove, FlowRun } from '../shared/flow.js';

type Row = Record<string, any>;

export function flowHistory(db: Db): FlowHistory {
  const cards = (
    db
      .prepare(
        `SELECT c.id, c.title, c.app_id, c.status, c.archived, c.created_at,
           (SELECT json_extract(e.payload_json, '$.status') FROM events e
             WHERE e.card_id = c.id AND e.type = 'created' ORDER BY e.id LIMIT 1) AS created_status
         FROM cards c ORDER BY c.id`,
      )
      .all() as Row[]
  ).map(
    (r): FlowCard => ({
      id: r.id,
      title: r.title,
      appId: r.app_id ?? null,
      status: r.status as Status,
      archived: r.archived === 1,
      createdAt: r.created_at,
      // A card with no `created` event (none today) is taken as created in the backlog.
      createdStatus: (r.created_status as Status | null) ?? 'backlog',
    }),
  );
  const moves = (
    db
      .prepare(
        `SELECT card_id, created_at, json_extract(payload_json, '$.from') AS f, json_extract(payload_json, '$.to') AS t, author
         FROM events WHERE type = 'moved' ORDER BY id`,
      )
      .all() as Row[]
  ).map((r): FlowMove => [r.card_id, r.created_at, r.f, r.t, r.author]);
  const archives = (
    db.prepare(`SELECT card_id, created_at, type FROM events WHERE type IN ('archived', 'unarchived') ORDER BY id`).all() as Row[]
  ).map((r): FlowArchive => [r.card_id, r.created_at, r.type === 'archived']);
  const runs = (db.prepare('SELECT card_id, started_at FROM executions ORDER BY id').all() as Row[]).map(
    (r): FlowRun => [r.card_id, r.started_at],
  );
  return { now: nowIso(), cards, moves, archives, runs };
}
