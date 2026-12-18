// Flow over time (card #408): created, resolved and open cards day by day, rebuilt from the `moved`,
// `created` and `archived` events. The server ships the raw history (`flowHistory`); this pure module
// turns it into the series and numbers of the "Acompanhamento" view, in the viewer's local days.

import type { Status } from './domain.js';
import type { FlowTokenRun, TokenLimit } from './flow-tokens.js';

export interface FlowCard {
  id: number;
  title: string;
  appId: number | null;
  status: Status;
  archived: boolean;
  createdAt: string;
  /** List the card was created in (the `created` event); `triage` for an import suggestion. */
  createdStatus: Status;
}

/** One change of list: card, when, from, to, who. */
export type FlowMove = [cardId: number, at: string, from: Status, to: Status, author: string];
/** Archive (true) or unarchive (false) of a card. */
export type FlowArchive = [cardId: number, at: string, archived: boolean];
/** Start of an agent run. */
export type FlowRun = [cardId: number, at: string];

export interface FlowHistory {
  now: string;
  cards: FlowCard[];
  moves: FlowMove[];
  archives: FlowArchive[];
  runs: FlowRun[];
  /** Runs that counted tokens, by agent and model (card #643). Absent from a server older than the view. */
  tokens?: FlowTokenRun[];
  /** The plan limit in tokens, estimated from the readings the Claude Code runs kept (card #643); null without one. */
  tokenLimit?: TokenLimit | null;
}

/** Who holds an open card: the stacks of the burndown, bottom to top. */
export const FLOW_GROUPS = ['you', 'agent', 'third', 'backlog'] as const;
export type FlowGroup = (typeof FLOW_GROUPS)[number];

/** Group of an open list; null for a list that is not open work (done, triage). */
export function groupOf(status: Status): FlowGroup | null {
  switch (status) {
    case 'review':
    case 'waiting_user':
      return 'you';
    case 'ready':
    case 'running':
      return 'agent';
    case 'waiting_third_party':
      return 'third';
    case 'backlog':
      return 'backlog';
    default:
      return null;
  }
}

/** All cards (null), one project (its id) or the cards without a project ('none'). */
export type FlowAppFilter = number | 'none' | null;

export interface FlowOptions {
  /** Number of local days, today included; null = since the first card. */
  days: number | null;
  app: FlowAppFilter;
}

export interface FlowDay {
  /** Local calendar day, YYYY-MM-DD. */
  day: string;
  created: number;
  done: number;
  /** Since the start of the period, this day included. */
  cumCreated: number;
  cumDone: number;
  /** Open cards at the end of the day (now, for today), per group. */
  open: Record<FlowGroup, number>;
  openTotal: number;
}

export interface FlowNumbers {
  created: number;
  /** Distinct cards that entered "Concluída" in the period. */
  done: number;
  openStart: number;
  openNow: number;
  /** Creation to the (last) entry into "Concluída", for the cards done in the period, in ms. */
  leadMedian: number | null;
  leadP85: number | null;
  /** Stints in "Em revisão" that ended in the period, in ms. */
  reviewMedian: number | null;
  /** Share (0..1) of the cards done in the period that the user never sent back from review or done. */
  firstPass: number | null;
  /** Moves by the user from "Em revisão" or "Concluída" back to the queue or the backlog. */
  adjustments: number;
  /** Not-done cards archived in the period: left the open work without being resolved. */
  discarded: number;
  runs: number;
  /** Runs that ended in "Aguardando você" (a question or a stop). */
  questions: number;
}

export interface FlowAging {
  id: number;
  title: string;
  appId: number | null;
  status: Status;
  /** When the card entered its current list. */
  since: string;
  createdAt: string;
}

export interface FlowAppRow {
  appId: number | null;
  created: number;
  done: number;
  openNow: number;
  leadMedian: number | null;
}

export interface FlowResult {
  start: string;
  end: string;
  days: FlowDay[];
  numbers: FlowNumbers;
  /** Same numbers for the period of the same length right before; null for "since the first card". */
  previous: FlowNumbers | null;
  /** Open cards, the longest in their current list first. */
  aging: FlowAging[];
  /** One row per project with any activity or open card in the period (all-projects view only). */
  byApp: FlowAppRow[];
}

/** Local calendar day of a moment. */
export function localDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function startOfLocalDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function addLocalDays(ms: number, n: number): number {
  const d = new Date(ms);
  d.setDate(d.getDate() + n);
  return d.getTime();
}

/** Nearest-rank percentile (0..1) of a list; null when empty. */
export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil(p * sorted.length));
  return sorted[rank - 1];
}

/** One step of a card's life: from `at` on, it sits in `status`, archived or not. */
interface Step {
  at: number;
  status: Status;
  archived: boolean;
}

interface Life {
  card: FlowCard;
  /** When the card became work: its creation, or its first move out of triage. Null while it is a suggestion. */
  bornAt: number | null;
  steps: Step[];
  moves: { at: number; from: Status; to: Status; author: string }[];
}

function isOpen(step: Step | undefined): boolean {
  return !!step && !step.archived && groupOf(step.status) !== null;
}

/** Step in force at a moment (the last one at or before it); undefined before the card existed. */
function stepAt(life: Life, ms: number): Step | undefined {
  let found: Step | undefined;
  for (const s of life.steps) {
    if (s.at > ms) break;
    found = s;
  }
  return found;
}

function buildLives(history: FlowHistory, app: FlowAppFilter): Life[] {
  const wanted = (c: FlowCard) => app === null || (app === 'none' ? c.appId === null : c.appId === app);
  const lives = new Map<number, Life>();
  for (const card of history.cards) {
    if (!wanted(card)) continue;
    const at = Date.parse(card.createdAt);
    lives.set(card.id, {
      card,
      bornAt: card.createdStatus === 'triage' ? null : at,
      steps: [{ at, status: card.createdStatus, archived: false }],
      moves: [],
    });
  }
  type Change = { at: number; order: number; apply: (life: Life, prev: Step) => Step };
  const changes = new Map<number, Change[]>();
  const push = (id: number, c: Change) => {
    if (!lives.has(id)) return;
    const list = changes.get(id) ?? [];
    list.push(c);
    changes.set(id, list);
  };
  history.moves.forEach(([id, at, from, to, author], order) => {
    const ms = Date.parse(at);
    push(id, {
      at: ms,
      order,
      apply: (life, prev) => {
        life.moves.push({ at: ms, from, to, author });
        if (life.bornAt === null && from === 'triage' && to !== 'triage') life.bornAt = ms;
        return { at: ms, status: to, archived: prev.archived };
      },
    });
  });
  history.archives.forEach(([id, at, archived], order) => {
    const ms = Date.parse(at);
    push(id, { at: ms, order: history.moves.length + order, apply: (_life, prev) => ({ at: ms, status: prev.status, archived }) });
  });
  for (const [id, list] of changes) {
    const life = lives.get(id)!;
    list.sort((a, b) => a.at - b.at || a.order - b.order);
    for (const c of list) life.steps.push(c.apply(life, life.steps[life.steps.length - 1]));
  }
  return [...lives.values()];
}

/** Returns from review or done to the queue or the backlog, asked by the user (an adjustment or a reopening). */
function isAdjustment(m: { from: Status; to: Status; author: string }): boolean {
  return m.author === 'user' && (m.from === 'review' || m.from === 'done') && (m.to === 'ready' || m.to === 'backlog');
}

function numbersFor(lives: Life[], history: FlowHistory, from: number, to: number): FlowNumbers {
  const inWindow = (ms: number) => ms >= from && ms < to;
  let created = 0;
  let adjustments = 0;
  let discarded = 0;
  let questions = 0;
  let openStart = 0;
  let openNow = 0;
  let firstPassYes = 0;
  const lead: number[] = [];
  const review: number[] = [];
  const ids = new Set<number>();
  for (const life of lives) {
    ids.add(life.card.id);
    if (life.bornAt !== null && inWindow(life.bornAt)) created++;
    if (life.bornAt !== null && life.bornAt < from && isOpen(stepAt(life, from - 1))) openStart++;
    if (isOpen(stepAt(life, to - 1))) openNow++;
    let lastDone: number | null = null;
    let reviewSince: number | null = null;
    for (const m of life.moves) {
      if (m.to === 'review') reviewSince = m.at;
      else if (m.from === 'review' && reviewSince !== null) {
        if (inWindow(m.at)) review.push(m.at - reviewSince);
        reviewSince = null;
      }
      if (!inWindow(m.at)) continue;
      if (m.to === 'done') lastDone = m.at;
      if (isAdjustment(m)) adjustments++;
      if (m.from === 'running' && m.to === 'waiting_user') questions++;
    }
    if (lastDone !== null) {
      lead.push(lastDone - (life.bornAt ?? Date.parse(life.card.createdAt)));
      const returned = life.moves.some((m) => m.at <= lastDone! && isAdjustment(m));
      if (!returned) firstPassYes++;
    }
    for (let i = 1; i < life.steps.length; i++) {
      const s = life.steps[i];
      const prev = life.steps[i - 1];
      if (s.archived && !prev.archived && inWindow(s.at) && groupOf(prev.status) !== null) discarded++;
    }
  }
  const runs = history.runs.filter(([id, at]) => ids.has(id) && inWindow(Date.parse(at))).length;
  return {
    created,
    done: lead.length,
    openStart,
    openNow,
    leadMedian: percentile(lead, 0.5),
    leadP85: percentile(lead, 0.85),
    reviewMedian: percentile(review, 0.5),
    firstPass: lead.length ? firstPassYes / lead.length : null,
    adjustments,
    discarded,
    runs,
    questions,
  };
}

export function computeFlow(history: FlowHistory, options: FlowOptions): FlowResult {
  const now = Date.parse(history.now);
  const lives = buildLives(history, options.app);
  const today = startOfLocalDay(now);
  const births = lives.map((l) => l.bornAt).filter((x): x is number => x !== null);
  const firstDay = births.length ? startOfLocalDay(Math.min(...births)) : today;
  // A period longer than the history starts on the first card's day: no run of empty days on the left,
  // and no previous period to compare with.
  const clamped = options.days === null || addLocalDays(today, -(Math.max(1, options.days) - 1)) < firstDay;
  const start = clamped ? firstDay : addLocalDays(today, -(Math.max(1, options.days!) - 1));
  const end = now + 1;

  // A card done more than once in the period counts once, on the day of its last entry into "Concluída",
  // so the burnup ends on the same number as the "Concluídos" figure.
  const lastDone = new Map<Life, number>();
  for (const life of lives) {
    for (const m of life.moves) if (m.to === 'done' && m.at >= start && m.at < end) lastDone.set(life, m.at);
  }

  const days: FlowDay[] = [];
  let cumCreated = 0;
  let cumDone = 0;
  for (let dayStart = start; dayStart <= today; dayStart = addLocalDays(dayStart, 1)) {
    const dayEnd = Math.min(addLocalDays(dayStart, 1), end);
    const open: Record<FlowGroup, number> = { you: 0, agent: 0, third: 0, backlog: 0 };
    let created = 0;
    let done = 0;
    for (const life of lives) {
      if (life.bornAt !== null && life.bornAt >= dayStart && life.bornAt < dayEnd) created++;
      const doneAt = lastDone.get(life);
      if (doneAt !== undefined && doneAt >= dayStart && doneAt < dayEnd) done++;
      const step = stepAt(life, dayEnd - 1);
      if (isOpen(step)) open[groupOf(step!.status)!]++;
    }
    cumCreated += created;
    cumDone += done;
    days.push({
      day: localDay(dayStart),
      created,
      done,
      cumCreated,
      cumDone,
      open,
      openTotal: FLOW_GROUPS.reduce((n, g) => n + open[g], 0),
    });
  }

  const numbers = numbersFor(lives, history, start, end);
  const previous = clamped ? null : numbersFor(lives, history, addLocalDays(start, -Math.max(1, options.days!)), start);

  const aging: FlowAging[] = [];
  for (const life of lives) {
    const step = life.steps[life.steps.length - 1];
    if (!isOpen(step) || life.card.archived) continue;
    // The current list began at the last step that changed the list (an archive round-trip keeps it).
    let since = life.steps[0].at;
    for (let i = 1; i < life.steps.length; i++) if (life.steps[i].status !== life.steps[i - 1].status) since = life.steps[i].at;
    aging.push({
      id: life.card.id,
      title: life.card.title,
      appId: life.card.appId,
      status: step.status,
      since: new Date(since).toISOString(),
      createdAt: life.card.createdAt,
    });
  }
  aging.sort((a, b) => Date.parse(a.since) - Date.parse(b.since) || a.id - b.id);

  const byApp: FlowAppRow[] = [];
  if (options.app === null) {
    const groups = new Map<number | null, Life[]>();
    for (const life of lives) {
      const list = groups.get(life.card.appId) ?? [];
      list.push(life);
      groups.set(life.card.appId, list);
    }
    for (const [appId, list] of groups) {
      const n = numbersFor(list, history, start, end);
      if (n.created || n.done || n.openNow) byApp.push({ appId, created: n.created, done: n.done, openNow: n.openNow, leadMedian: n.leadMedian });
    }
    byApp.sort((a, b) => b.openNow - a.openNow || b.done - a.done || b.created - a.created);
  }

  return { start: new Date(start).toISOString(), end: history.now, days, numbers, previous, aging, byApp };
}

/**
 * Days until the open work reaches zero if the period's pace holds: positive when more cards are done
 * than created, null otherwise (the open work grows or stays) or with nothing open.
 */
export function daysToZero(numbers: FlowNumbers, periodDays: number): number | null {
  const burn = (numbers.done - numbers.created) / Math.max(1, periodDays);
  if (burn <= 0 || numbers.openNow === 0) return null;
  return Math.ceil(numbers.openNow / burn);
}
