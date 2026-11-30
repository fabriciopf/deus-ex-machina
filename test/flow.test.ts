import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { computeFlow, daysToZero, groupOf, localDay, percentile, type FlowHistory } from '../src/shared/flow.js';
import { makeContext } from './helpers.js';

// Local noon of a day in November 2026, so a day boundary never depends on the machine's time zone.
const at = (day: number, hour = 12) => new Date(2026, 10, day, hour).toISOString();
const H = 3_600_000;

/**
 * Four cards, "now" = 20/11 18h:
 *  #1 (app 1) created 16/11 → queue → review 17/11 → sent back by the user → review → done 19/11.
 *  #2 (app 1) created 18/11 → review → done 18/11 22h, first pass.
 *  #3 (no app) created 17/11 in the backlog, archived 19/11 without being done.
 *  #4 an import suggestion created 10/11 in triage, accepted into the queue on 20/11; asks a question.
 */
function history(): FlowHistory {
  return {
    now: at(20, 18),
    cards: [
      { id: 1, title: 'Um', appId: 1, status: 'done', archived: false, createdAt: at(16), createdStatus: 'backlog' },
      { id: 2, title: 'Dois', appId: 1, status: 'done', archived: false, createdAt: at(18), createdStatus: 'ready' },
      { id: 3, title: 'Três', appId: null, status: 'backlog', archived: true, createdAt: at(17), createdStatus: 'backlog' },
      { id: 4, title: 'Quatro', appId: null, status: 'waiting_user', archived: false, createdAt: at(10), createdStatus: 'triage' },
    ],
    moves: [
      [1, at(16, 13), 'backlog', 'ready', 'user'],
      [1, at(16, 14), 'ready', 'running', 'system'],
      [1, at(17, 10), 'running', 'review', 'system'],
      [1, at(17, 16), 'review', 'ready', 'user'],
      [1, at(17, 17), 'ready', 'running', 'system'],
      [1, at(18, 9), 'running', 'review', 'system'],
      [1, at(19, 9), 'review', 'done', 'user'],
      [2, at(18, 13), 'ready', 'running', 'system'],
      [2, at(18, 14), 'running', 'review', 'system'],
      [2, at(18, 22), 'review', 'done', 'user'],
      [4, at(20, 9), 'triage', 'ready', 'user'],
      [4, at(20, 10), 'ready', 'running', 'system'],
      [4, at(20, 11), 'running', 'waiting_user', 'system'],
    ],
    archives: [[3, at(19, 15), true]],
    runs: [
      [1, at(16, 14)],
      [1, at(17, 17)],
      [2, at(18, 13)],
      [4, at(20, 10)],
    ],
  };
}

describe('flow over time (card #408)', () => {
  it('groups the open lists by who holds the card; done and triage are not open work', () => {
    expect(groupOf('review')).toBe('you');
    expect(groupOf('waiting_user')).toBe('you');
    expect(groupOf('ready')).toBe('agent');
    expect(groupOf('running')).toBe('agent');
    expect(groupOf('waiting_third_party')).toBe('third');
    expect(groupOf('backlog')).toBe('backlog');
    expect(groupOf('done')).toBeNull();
    expect(groupOf('triage')).toBeNull();
  });

  it('nearest-rank percentile', () => {
    expect(percentile([], 0.5)).toBeNull();
    expect(percentile([5, 1, 3], 0.5)).toBe(3);
    expect(percentile([1, 2, 3, 4], 0.5)).toBe(2);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.85)).toBe(9);
  });

  it('rebuilds each local day: created, done and open per group at the end of the day', () => {
    const r = computeFlow(history(), { days: 5, app: null });
    expect(r.days.map((d) => d.day)).toEqual(['2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20']);
    expect(r.days.map((d) => d.created)).toEqual([1, 1, 1, 0, 1]);
    expect(r.days.map((d) => d.done)).toEqual([0, 0, 1, 1, 0]);
    expect(r.days.map((d) => d.cumCreated)).toEqual([1, 2, 3, 3, 4]);
    expect(r.days.map((d) => d.cumDone)).toEqual([0, 0, 1, 2, 2]);
    // 16: #1 running. 17: #1 running again, #3 backlog. 18: #1 review, #3 backlog (#2 done at 22h).
    // 19: #1 done, #3 archived → nothing open. 20 (now): #4 waiting for the user.
    expect(r.days.map((d) => d.open)).toEqual([
      { you: 0, agent: 1, third: 0, backlog: 0 },
      { you: 0, agent: 1, third: 0, backlog: 1 },
      { you: 1, agent: 0, third: 0, backlog: 1 },
      { you: 0, agent: 0, third: 0, backlog: 0 },
      { you: 1, agent: 0, third: 0, backlog: 0 },
    ]);
    expect(r.days.map((d) => d.openTotal)).toEqual([1, 2, 2, 0, 1]);
  });

  it('numbers of the period: lead time, review wait, first pass, adjustments, discarded, runs, questions', () => {
    const n = computeFlow(history(), { days: 5, app: null }).numbers;
    expect(n.created).toBe(4);
    expect(n.done).toBe(2);
    expect(n.openStart).toBe(0);
    expect(n.openNow).toBe(1);
    // #1: 16/11 12h → 19/11 9h = 69 h. #2: 18/11 12h → 22h = 10 h.
    expect(n.leadMedian).toBe(10 * H);
    expect(n.leadP85).toBe(69 * H);
    // Review stints: #1 6 h (sent back) and 24 h, #2 8 h → median 8 h.
    expect(n.reviewMedian).toBe(8 * H);
    // #1 came back from review once; #2 went straight through.
    expect(n.firstPass).toBe(0.5);
    expect(n.adjustments).toBe(1);
    expect(n.discarded).toBe(1);
    expect(n.runs).toBe(4);
    expect(n.questions).toBe(1);
  });

  it('a suggestion counts as created when it leaves triage, not when it was imported', () => {
    const r = computeFlow(history(), { days: 1, app: null });
    expect(r.days).toHaveLength(1);
    expect(r.numbers.created).toBe(1);
    expect(r.numbers.openStart).toBe(0);
    // A card still in triage is not work yet, on any day.
    const h = history();
    h.moves = h.moves.filter((m) => m[0] !== 4);
    h.cards[3].status = 'triage';
    const all = computeFlow(h, { days: null, app: null });
    expect(all.numbers.created).toBe(3);
    expect(all.days[0].day).toBe('2026-11-16');
    expect(all.aging.map((a) => a.id)).toEqual([]);
  });

  it('compares with the period of the same length right before', () => {
    const r = computeFlow(history(), { days: 2, app: null });
    expect(r.start).toBe(new Date(2026, 10, 19).toISOString());
    expect(r.numbers.created).toBe(1);
    expect(r.numbers.done).toBe(1);
    // 17 and 18/11: #3 and #2 created, #2 done.
    expect(r.previous).toMatchObject({ created: 2, done: 1 });
    expect(r.numbers.openStart).toBe(2);
    expect(computeFlow(history(), { days: null, app: null }).previous).toBeNull();
    // A period longer than the history starts on the first card's day, with nothing to compare.
    const long = computeFlow(history(), { days: 30, app: null });
    expect(long.days[0].day).toBe('2026-11-16');
    expect(long.days).toHaveLength(5);
    expect(long.previous).toBeNull();
  });

  it('a card done twice in the period counts once, on its last day, so the burnup ends on the figure', () => {
    const h = history();
    h.moves.push([2, at(19, 8), 'done', 'ready', 'user'], [2, at(19, 9), 'ready', 'review', 'system'], [2, at(19, 10), 'review', 'done', 'user']);
    const r = computeFlow(h, { days: 5, app: null });
    expect(r.days.map((d) => d.done)).toEqual([0, 0, 0, 2, 0]);
    expect(r.days[r.days.length - 1].cumDone).toBe(r.numbers.done);
    // Reopening from "Concluída" is an adjustment, and #2 no longer passed first time.
    expect(r.numbers.adjustments).toBe(2);
    expect(r.numbers.firstPass).toBe(0);
  });

  it('filters by project, or by the cards without one, and lists the projects only without a filter', () => {
    const one = computeFlow(history(), { days: 5, app: 1 });
    expect(one.numbers).toMatchObject({ created: 2, done: 2, openNow: 0, runs: 3 });
    expect(one.byApp).toEqual([]);
    const none = computeFlow(history(), { days: 5, app: 'none' });
    expect(none.numbers).toMatchObject({ created: 2, done: 0, openNow: 1, discarded: 1 });
    const all = computeFlow(history(), { days: 5, app: null });
    expect(all.byApp).toEqual([
      { appId: null, created: 2, done: 0, openNow: 1, leadMedian: null },
      { appId: 1, created: 2, done: 2, openNow: 0, leadMedian: 10 * H },
    ]);
  });

  it('aging lists the open cards, the longest in their current list first', () => {
    const h = history();
    h.cards.push({ id: 5, title: 'Cinco', appId: null, status: 'waiting_third_party', archived: false, createdAt: at(15), createdStatus: 'backlog' });
    h.moves.push([5, at(15, 13), 'backlog', 'waiting_third_party', 'user']);
    const r = computeFlow(h, { days: 5, app: null });
    expect(r.aging.map((a) => [a.id, a.status, a.since])).toEqual([
      [5, 'waiting_third_party', at(15, 13)],
      [4, 'waiting_user', at(20, 11)],
    ]);
  });

  it('days to zero only when the period burns more than it creates', () => {
    const base = computeFlow(history(), { days: 5, app: null }).numbers;
    expect(daysToZero(base, 5)).toBeNull();
    expect(daysToZero({ ...base, created: 1, done: 3, openNow: 4 }, 2)).toBe(4);
    expect(daysToZero({ ...base, created: 1, done: 3, openNow: 0 }, 2)).toBeNull();
  });

  it('localDay is the calendar day of the viewer', () => {
    expect(localDay(new Date(2026, 0, 5, 23, 59).getTime())).toBe('2026-01-05');
  });

  it('GET /api/flow returns the history the board recorded', async () => {
    const ctx = makeContext();
    const s = ctx.service;
    const a = s.createCard({ title: 'Feito' }, 'user', 'manual');
    s.moveCard(a.id, { status: 'ready' }, 'user');
    s.moveCard(a.id, { status: 'running' }, 'system');
    s.moveCard(a.id, { status: 'review' }, 'system');
    s.moveCard(a.id, { status: 'done' }, 'user');
    const b = s.createCard({ title: 'Descartado' }, 'user', 'manual');
    s.setArchived(b.id, true, 'user');
    const c = s.createCard({ title: 'Aberto' }, 'user', 'manual');
    const app = await buildApp(ctx);
    const h = (await app.inject({ method: 'GET', url: '/api/flow' })).json() as FlowHistory;
    await app.close();
    expect(h.cards.map((x) => [x.id, x.status, x.archived, x.createdStatus])).toEqual([
      [a.id, 'done', false, 'backlog'],
      [b.id, 'backlog', true, 'backlog'],
      [c.id, 'backlog', false, 'backlog'],
    ]);
    expect(h.moves.map(([id, , from, to, author]) => [id, from, to, author])).toEqual([
      [a.id, 'backlog', 'ready', 'user'],
      [a.id, 'ready', 'running', 'system'],
      [a.id, 'running', 'review', 'system'],
      [a.id, 'review', 'done', 'user'],
    ]);
    expect(h.archives.map(([id, , archived]) => [id, archived])).toEqual([[b.id, true]]);
    const r = computeFlow(h, { days: 1, app: null });
    expect(r.numbers).toMatchObject({ created: 3, done: 1, openNow: 1, discarded: 1, firstPass: 1 });
  });
});
