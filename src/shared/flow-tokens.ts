// Tokens by model and agent in the "Acompanhamento" view (card #643), against the plan limit that stops a
// steady pace first. Claude Code reports its plan only as a share of each window (5 hours and 7 days,
// `rate_limit_event`), never in tokens; every run keeps the reading it started and ended with (D127). So
// the limit in tokens is estimated: the Board's own price-weighted tokens in a window divided by the share
// of the window used at its peak reading. The server estimates it (`estimateTokenLimit`); the view spreads
// the runs over the viewer's local days (`computeTokenUsage`).

import { addLocalDays, localDay, startOfLocalDay, type FlowAppFilter, type FlowHistory, type FlowResult } from './flow.js';

/** One run that counted tokens: card, start, agent, model, price-weighted tokens (null = raw sum only, before migration 18). */
export type FlowTokenRun = [cardId: number, at: string, agent: string, model: string | null, equivalent: number | null];

export type PlanWindowKind = 'fiveHour' | 'sevenDay';
export const PLAN_WINDOWS: PlanWindowKind[] = ['fiveHour', 'sevenDay'];
export const PLAN_WINDOW_MS: Record<PlanWindowKind, number> = { fiveHour: 5 * 3_600_000, sevenDay: 7 * 86_400_000 };
const DAY_MS = 86_400_000;

/** Agent whose plan the readings describe: the readings come from Claude Code's own stream. */
export const LIMIT_AGENT = 'claude';

/** A reading of the plan windows: share used (0..1) and renewal (unix seconds) of each. */
export interface PlanReading {
  observedAt: number;
  fiveHour: { utilization: number; resetsAt: number } | null;
  sevenDay: { utilization: number; resetsAt: number } | null;
}

/**
 * Below this share the reading is too coarse to divide by: the plan reports whole percents, so 3% read
 * could be 2.5% or 3.5%, a ±17% swing in the estimate.
 */
export const MIN_SHARE: Record<PlanWindowKind, number> = { fiveHour: 0.2, sevenDay: 0.1 };
/** The estimate is the median of the most recent windows: the plan's limits change now and then. */
export const MAX_SAMPLES = 8;

export interface TokenLimit {
  agent: typeof LIMIT_AGENT;
  /** The window a steady pace hits first: the one that holds the fewest tokens per hour. */
  window: PlanWindowKind;
  /** Price-weighted tokens the window holds: the median over the windows measured. */
  capacity: number;
  /** The same limit spread over a day: capacity × 24 h ÷ window length. */
  perDay: number;
  /** Windows the estimate came from. */
  samples: number;
  /** The other window, spread over a day; null when it could not be measured. */
  otherPerDay: number | null;
  /** Latest reading of the limiting window; null when there is none or it has renewed since. */
  current: { utilization: number; resetsAt: number; observedAt: string } | null;
}

/** A run as the estimate needs it. */
export interface LimitRun {
  at: number;
  agent: string;
  equivalent: number | null;
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Capacity in tokens of each window measured, oldest first. */
export function windowCapacities(kind: PlanWindowKind, runs: LimitRun[], readings: PlanReading[]): number[] {
  // The peak reading of each window (the highest share, the latest on a tie), before it renewed.
  const peaks = new Map<number, { share: number; at: number }>();
  for (const r of readings) {
    const w = r[kind];
    if (!w || r.observedAt > w.resetsAt * 1000) continue;
    const prev = peaks.get(w.resetsAt);
    if (!prev || w.utilization > prev.share || (w.utilization === prev.share && r.observedAt > prev.at)) peaks.set(w.resetsAt, { share: w.utilization, at: r.observedAt });
  }
  const mine = runs.filter((r) => r.agent === LIMIT_AGENT);
  const out: number[] = [];
  for (const [resetsAt, peak] of [...peaks].sort((a, b) => a[0] - b[0])) {
    if (peak.share < MIN_SHARE[kind]) continue;
    const from = resetsAt * 1000 - PLAN_WINDOW_MS[kind];
    const inside = mine.filter((r) => r.at >= from && r.at <= peak.at);
    // A run that kept only the raw sum would understate the window: leave the window out.
    if (inside.some((r) => r.equivalent === null)) continue;
    const tokens = inside.reduce((n, r) => n + (r.equivalent ?? 0), 0);
    if (tokens > 0) out.push(tokens / peak.share);
  }
  return out;
}

/**
 * The plan limit in price-weighted tokens, for the window that stops a steady pace first. Null without a
 * single window measured. Sessions outside the Board (VS Code, the terminal) also move the plan, so the
 * estimate leans low: the true limit is at least this.
 */
export function estimateTokenLimit(runs: LimitRun[], readings: PlanReading[], now: number): TokenLimit | null {
  const measured = PLAN_WINDOWS.map((kind) => {
    const caps = windowCapacities(kind, runs, readings).slice(-MAX_SAMPLES);
    if (!caps.length) return null;
    const capacity = median(caps);
    return { kind, capacity, samples: caps.length, perDay: (capacity * DAY_MS) / PLAN_WINDOW_MS[kind] };
  }).filter((m): m is NonNullable<typeof m> => m !== null);
  if (!measured.length) return null;
  measured.sort((a, b) => a.perDay - b.perDay);
  const [limit, other] = measured;
  let latest: PlanReading | null = null;
  for (const r of readings) if (r[limit.kind] && (!latest || r.observedAt > latest.observedAt)) latest = r;
  const w = latest?.[limit.kind];
  return {
    agent: LIMIT_AGENT,
    window: limit.kind,
    capacity: Math.round(limit.capacity),
    perDay: Math.round(limit.perDay),
    samples: limit.samples,
    otherPerDay: other ? Math.round(other.perDay) : null,
    current: latest && w && w.resetsAt * 1000 > now ? { utilization: w.utilization, resetsAt: w.resetsAt, observedAt: new Date(latest.observedAt).toISOString() } : null,
  };
}

/** A reading kept as JSON (`usage_start_json`, `usage_end_json`, the `usageSnapshot` setting); null when unreadable. */
export function parsePlanReading(raw: unknown): PlanReading | null {
  let v: unknown = raw;
  if (typeof raw === 'string') {
    try {
      v = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, any>;
  const at = typeof o.observedAt === 'string' ? Date.parse(o.observedAt) : NaN;
  if (!Number.isFinite(at)) return null;
  const win = (w: any) => (w && typeof w.utilization === 'number' && typeof w.resetsAt === 'number' ? { utilization: w.utilization, resetsAt: w.resetsAt } : null);
  const fiveHour = win(o.fiveHour);
  const sevenDay = win(o.sevenDay);
  return fiveHour || sevenDay ? { observedAt: at, fiveHour, sevenDay } : null;
}

// ---------- the view's side: series by local day ----------

/** Series beyond this many fold into "Outros", which takes the last color. */
export const MAX_TOKEN_SERIES = 5;
export const OTHER_SERIES = 'other';

export interface TokenSeries {
  /** `agent|model`, or `other`. */
  key: string;
  agent: string | null;
  model: string | null;
  /** Fixed color slot, 0-based: the order the series first appeared in the whole history, so a filter never repaints one. */
  slot: number;
  /** Price-weighted tokens per day of the period. */
  values: number[];
  total: number;
}

export interface TokenUsage {
  /** Series with tokens in the period, in slot order. */
  series: TokenSeries[];
  /** Tokens of the limit's agent: in the period and in the previous one of the same length (null for "since the first card"). */
  limited: number;
  limitedPrev: number | null;
  /** What the limit allows in the period (perDay × the days measured) and the share of it used; null without a limit. */
  usable: number | null;
  share: number | null;
  usablePrev: number | null;
  sharePrev: number | null;
  /** Runs in the period that kept only the raw sum (before migration 18): left out of the chart and the share. */
  undetailed: number;
}

const seriesKey = (agent: string, model: string | null) => `${agent}|${model ?? ''}`;

/**
 * Tokens by agent and model, day by day over the days of `flow`, for the cards of the project filter. The
 * share counts only the limit's agent (the plan is Claude Code's) and its usable amount starts at the
 * first run that recorded the token parts: before that nothing can be measured.
 */
export function computeTokenUsage(history: FlowHistory, flow: FlowResult, options: { days: number | null; app: FlowAppFilter }): TokenUsage {
  const runs = history.tokens ?? [];
  const limit = history.tokenLimit ?? null;
  const appOf = new Map(history.cards.map((c) => [c.id, c.appId]));
  const wanted = (cardId: number) => {
    if (options.app === null) return true;
    if (!appOf.has(cardId)) return false;
    const app = appOf.get(cardId) ?? null;
    return options.app === 'none' ? app === null : app === options.app;
  };

  // Slots by first appearance in the whole history: the same series keeps its color whatever the filter.
  // Only runs that can be drawn take a slot (a raw-sum run never shows up as a series).
  const order: string[] = [];
  for (const [, , agent, model, eq] of runs) {
    const key = seriesKey(agent, model);
    if (eq !== null && !order.includes(key)) order.push(key);
  }
  const slotOf = (key: string) => {
    const i = order.indexOf(key);
    return i < MAX_TOKEN_SERIES ? i : MAX_TOKEN_SERIES;
  };

  const start = Date.parse(flow.start);
  const end = Date.parse(flow.end) + 1;
  const index = new Map(flow.days.map((d, i) => [d.day, i]));
  const bySlot = new Map<number, TokenSeries>();
  let limited = 0;
  let undetailed = 0;
  for (const [cardId, at, agent, model, eq] of runs) {
    const ms = Date.parse(at);
    if (ms < start || ms >= end || !wanted(cardId)) continue;
    if (eq === null) {
      undetailed++;
      continue;
    }
    const i = index.get(localDay(ms));
    if (i === undefined) continue;
    const slot = slotOf(seriesKey(agent, model));
    let s = bySlot.get(slot);
    if (!s) {
      const folded = slot === MAX_TOKEN_SERIES;
      s = { key: folded ? OTHER_SERIES : seriesKey(agent, model), agent: folded ? null : agent, model: folded ? null : model, slot, values: new Array<number>(flow.days.length).fill(0), total: 0 };
      bySlot.set(slot, s);
    }
    s.values[i] += eq;
    s.total += eq;
    if (agent === LIMIT_AGENT) limited += eq;
  }
  const series = [...bySlot.values()].filter((s) => s.total > 0).sort((a, b) => a.slot - b.slot);

  // The usable amount begins where tokens began to be measured: the first run with the four parts.
  let measuredFrom = Infinity;
  for (const [, at, , , eq] of runs) if (eq !== null) measuredFrom = Math.min(measuredFrom, startOfLocalDay(Date.parse(at)));
  const usableFor = (from: number, to: number) => {
    if (!limit || !Number.isFinite(measuredFrom)) return null;
    const days = Math.max(0, to - Math.max(from, measuredFrom)) / DAY_MS;
    return days > 0 ? limit.perDay * days : null;
  };
  const usable = usableFor(start, end);

  let limitedPrev: number | null = null;
  let usablePrev: number | null = null;
  if (flow.previous && options.days !== null) {
    const prevStart = addLocalDays(start, -Math.max(1, options.days));
    limitedPrev = 0;
    for (const [cardId, at, agent, , eq] of runs) {
      const ms = Date.parse(at);
      if (agent === LIMIT_AGENT && eq !== null && ms >= prevStart && ms < start && wanted(cardId)) limitedPrev += eq;
    }
    usablePrev = usableFor(prevStart, start);
  }
  return {
    series,
    limited,
    limitedPrev,
    usable,
    share: usable ? limited / usable : null,
    usablePrev,
    sharePrev: usablePrev && limitedPrev !== null ? limitedPrev / usablePrev : null,
    undetailed,
  };
}
