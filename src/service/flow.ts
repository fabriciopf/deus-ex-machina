// Raw history of the board for the "Acompanhamento" view (card #408). The view computes the series in
// the viewer's local days (src/shared/flow.ts); the server only reads what the events already record.
import { nowIso, type Db } from '../db/index.js';
import { DEFAULT_TOKEN_WEIGHTS, equivalentTokens, type Status, type TokenWeights, type UsageSnapshot } from '../shared/domain.js';
import type { FlowArchive, FlowCard, FlowHistory, FlowMove, FlowRun } from '../shared/flow.js';
import { estimateTokenLimit, parsePlanReading, type FlowTokenRun, type LimitRun, type PlanReading } from '../shared/flow-tokens.js';

type Row = Record<string, any>;

export interface FlowHistoryOptions {
  /** Weights of the price-weighted tokens (D127), from the settings. */
  weights?: TokenWeights;
  /** The latest plan reading the Board holds, which may be newer than any run's (card #643). */
  usage?: UsageSnapshot | null;
}

export function flowHistory(db: Db, options: FlowHistoryOptions = {}): FlowHistory {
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

  const executions = db
    .prepare(
      `SELECT card_id, started_at, agent, model, tokens_in, tokens_out, tokens_input, tokens_cache_write, tokens_cache_read,
         usage_start_json, usage_end_json
       FROM executions ORDER BY id`,
    )
    .all() as Row[];
  const runs = executions.map((r): FlowRun => [r.card_id, r.started_at]);

  // Tokens by agent and model (card #643), price-weighted with the current weights; a run from before
  // migration 18 kept only the raw sum and goes as null, never split (D127).
  const weights = options.weights ?? DEFAULT_TOKEN_WEIGHTS;
  const tokens: FlowTokenRun[] = [];
  const limitRuns: LimitRun[] = [];
  const readings = new Map<number, PlanReading>();
  for (const r of executions) {
    // A run from before migration 15 has no agent: it was always Claude Code. 'gemini' reads as Antigravity (D93).
    const agent = r.agent === 'gemini' ? 'antigravity' : (r.agent ?? 'claude');
    const detailed = r.tokens_input !== null && r.tokens_input !== undefined;
    const equivalent = detailed
      ? equivalentTokens({ input: r.tokens_input, cacheWrite: r.tokens_cache_write ?? 0, cacheRead: r.tokens_cache_read ?? 0, output: r.tokens_out ?? 0 }, weights)
      : null;
    if (equivalent !== null ? equivalent > 0 : (r.tokens_in ?? 0) + (r.tokens_out ?? 0) > 0) tokens.push([r.card_id, r.started_at, agent, r.model ?? null, equivalent]);
    limitRuns.push({ at: Date.parse(r.started_at), agent, equivalent });
    for (const raw of [r.usage_start_json, r.usage_end_json]) {
      const reading = raw ? parsePlanReading(raw) : null;
      if (reading) readings.set(reading.observedAt, reading);
    }
  }
  const latest = options.usage ? parsePlanReading(options.usage) : null;
  if (latest) readings.set(latest.observedAt, latest);
  const now = nowIso();
  const tokenLimit = estimateTokenLimit(limitRuns, [...readings.values()], Date.parse(now));
  return { now, cards, moves, archives, runs, tokens, tokenLimit };
}
