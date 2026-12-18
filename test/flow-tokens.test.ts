import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { equivalentTokens } from '../src/shared/domain.js';
import { computeFlow, type FlowHistory } from '../src/shared/flow.js';
import {
  MAX_TOKEN_SERIES,
  OTHER_SERIES,
  computeTokenUsage,
  estimateTokenLimit,
  parsePlanReading,
  windowCapacities,
  type LimitRun,
  type PlanReading,
  type TokenLimit,
} from '../src/shared/flow-tokens.js';
import { leftMargin } from '../src/ui/FlowCharts';
import { tokenSeriesLabel } from '../src/ui/FlowView';
import { setLang } from '../src/ui/i18n';
import { makeContext } from './helpers.js';

// Card #643: tokens by agent and model in the "Acompanhamento" view, the plan limit that stops a steady
// pace first (estimated from the readings each run keeps) and the share of the usable amount used.

const DAY = 86_400_000;
const HOUR = 3_600_000;
const base = Date.UTC(2026, 11, 1);
const sec = (ms: number) => ms / 1000;
const week = (share: number, resetsAt: number, observedAt: number): PlanReading => ({ observedAt, fiveHour: null, sevenDay: { utilization: share, resetsAt: sec(resetsAt) } });
const five = (share: number, resetsAt: number, observedAt: number): PlanReading => ({ observedAt, fiveHour: { utilization: share, resetsAt: sec(resetsAt) }, sevenDay: null });
const run = (at: number, equivalent: number | null, agent = 'claude'): LimitRun => ({ at, agent, equivalent });

/**
 * Weekly windows: W1 [base, +7d] peaks at 20% with 50 mi tokens of Claude Code (250 mi); W2 peaks at 40%
 * with 100 mi (250 mi); W3 peaks at 5% (too coarse); W4 holds a raw-sum run (left out). One 5-hour
 * window peaks at 25% with 10 mi (40 mi a session, 192 mi a day).
 */
function fixture(): { runs: LimitRun[]; readings: PlanReading[] } {
  const R1 = base + 7 * DAY;
  const R2 = base + 14 * DAY;
  const R3 = base + 21 * DAY;
  const R4 = base + 28 * DAY;
  const F1 = base + 2 * DAY;
  return {
    runs: [
      run(base + 0.5 * DAY, 10e6),
      run(F1 - 2 * HOUR, 10e6),
      run(F1, 30e6),
      run(base + 2 * DAY, 500e6, 'antigravity'),
      run(base + 4 * DAY, 99e6), // after W1's peak reading: not part of it
      run(base + 8 * DAY, 100e6),
      run(base + 22 * DAY, null),
    ],
    readings: [
      week(0.1, R1, base + 1 * DAY),
      week(0.2, R1, base + 3 * DAY),
      week(0.9, R1, base + 8 * DAY), // observed after the window renewed: ignored
      week(0.4, R2, base + 10 * DAY),
      week(0.05, R3, base + 15 * DAY),
      week(0.3, R4, base + 23 * DAY),
      five(0.25, F1, F1 - 1 * HOUR),
    ],
  };
}

describe('plan limit in tokens (card #643)', () => {
  it('reads a plan reading from JSON or an object, and refuses what it cannot read', () => {
    const json = '{"fiveHour":{"utilization":0.1,"resetsAt":1797550800,"status":"allowed"},"sevenDay":null,"observedAt":"2026-12-17T20:56:01.898Z"}';
    expect(parsePlanReading(json)).toEqual({ observedAt: Date.parse('2026-12-17T20:56:01.898Z'), fiveHour: { utilization: 0.1, resetsAt: 1797550800 }, sevenDay: null });
    expect(parsePlanReading({ sevenDay: { utilization: 0.4, resetsAt: 5 }, observedAt: '2026-12-01T00:00:00Z' })?.sevenDay).toEqual({ utilization: 0.4, resetsAt: 5 });
    expect(parsePlanReading('{nope')).toBeNull();
    expect(parsePlanReading({ observedAt: 'x', sevenDay: { utilization: 0.4, resetsAt: 5 } })).toBeNull();
    expect(parsePlanReading({ observedAt: '2026-12-01T00:00:00Z', fiveHour: null, sevenDay: null })).toBeNull();
  });

  it('measures each window at its peak, with the Claude Code tokens up to that reading', () => {
    const { runs, readings } = fixture();
    // W1: 50 mi ÷ 20%; W2: 100 mi ÷ 40%. W3 is under 10% and W4 has a raw-sum run.
    expect(windowCapacities('sevenDay', runs, readings)).toEqual([250e6, 250e6]);
    expect(windowCapacities('fiveHour', runs, readings)).toEqual([40e6]);
  });

  it('picks the window that holds the fewest tokens a day: the week, here', () => {
    const { runs, readings } = fixture();
    const limit = estimateTokenLimit(runs, readings, base + 24 * DAY)!;
    expect(limit).toEqual({
      agent: 'claude',
      window: 'sevenDay',
      capacity: 250e6,
      perDay: Math.round(250e6 / 7),
      samples: 2,
      otherPerDay: 192e6,
      current: { utilization: 0.3, resetsAt: sec(base + 28 * DAY), observedAt: new Date(base + 23 * DAY).toISOString() },
    });
    // Once the window renewed, the last reading no longer says how much of it is used.
    expect(estimateTokenLimit(runs, readings, base + 29 * DAY)!.current).toBeNull();
  });

  it('picks the 5-hour window when it is the tighter one', () => {
    const R = base + 7 * DAY;
    const F = base + 3 * DAY;
    const readings = [week(0.1, R, F), five(0.5, F, F - 0.5 * HOUR)];
    // Week: 10 mi ÷ 10% = 100 mi, 14,3 mi a day; 5 hours: 10 mi ÷ 50% = 20 mi a session, 96 mi a day.
    expect(estimateTokenLimit([run(F - HOUR, 10e6)], readings, F)!.window).toBe('sevenDay');
    // With 990 mi more earlier in the week, the week holds 10 bi (1,4 bi a day): the 5 hours stop first.
    const limit = estimateTokenLimit([run(base + DAY, 990e6), run(F - HOUR, 10e6)], readings, F)!;
    expect(limit).toMatchObject({ window: 'fiveHour', capacity: 20e6, perDay: 96e6, samples: 1 });
    expect(limit.otherPerDay).toBeCloseTo(1e10 / 7, -2);
    // Only one window measured: no other to compare with.
    const alone = estimateTokenLimit([run(F - HOUR, 10e6)], [five(0.5, F, F - 0.5 * HOUR)], F)!;
    expect(alone).toMatchObject({ window: 'fiveHour', otherPerDay: null });
  });

  it('gives no limit without a window measured', () => {
    expect(estimateTokenLimit([], [], base)).toBeNull();
    expect(estimateTokenLimit([run(base, 10e6)], [week(0.05, base + DAY, base + HOUR)], base)).toBeNull();
    // Only another agent's tokens: the plan reading is Claude Code's, nothing to divide.
    expect(estimateTokenLimit([run(base, 10e6, 'antigravity')], [week(0.5, base + DAY, base + HOUR)], base)).toBeNull();
  });
});

// ---------- the view's series ----------

const at = (day: number, hour = 12) => new Date(2026, 10, day, hour).toISOString();

const LIMIT: TokenLimit = { agent: 'claude', window: 'sevenDay', capacity: 70e6, perDay: 10e6, samples: 3, otherPerDay: 50e6, current: null };

/** "Now" = 20/11 18h. Card 1 in app 1, card 2 without a project; card 9 makes the history start on 01/11. */
function history(tokens: FlowHistory['tokens'], tokenLimit: TokenLimit | null = LIMIT): FlowHistory {
  return {
    now: at(20, 18),
    cards: [
      { id: 9, title: 'Velho', appId: null, status: 'done', archived: false, createdAt: at(1), createdStatus: 'backlog' },
      { id: 1, title: 'Um', appId: 1, status: 'done', archived: false, createdAt: at(15), createdStatus: 'backlog' },
      { id: 2, title: 'Dois', appId: null, status: 'done', archived: false, createdAt: at(15), createdStatus: 'backlog' },
    ],
    moves: [],
    archives: [],
    runs: [],
    tokens,
    tokenLimit,
  };
}

const usage = (h: FlowHistory, days: number | null, app: number | 'none' | null = null) => computeTokenUsage(h, computeFlow(h, { days, app }), { days, app });

describe('tokens by agent and model, day by day (card #643)', () => {
  const tokens: FlowHistory['tokens'] = [
    [1, at(8), 'claude', 'claude-opus-5-5', 20e6], // before both periods: only where the parts begin
    [1, at(12), 'claude', 'claude-opus-5-5', 30e6], // previous period, 11 to 15/11
    [1, at(16, 9), 'claude', 'claude-opus-5-5', 4e6],
    [2, at(16, 15), 'claude', 'claude-opus-5-5', 6e6],
    [2, at(18), 'antigravity', 'gemini-3.8-flash-medium', 7e6],
    [1, at(20, 10), 'claude', 'claude-sonnet-5-5', 5e6],
    [1, at(19), 'claude', null, null], // raw sum only
  ];

  it('stacks the price-weighted tokens of each agent and model on the day the run started', () => {
    const u = usage(history(tokens), 5);
    expect(u.series.map((s) => [s.key, s.slot, s.values, s.total])).toEqual([
      ['claude|claude-opus-5-5', 0, [10e6, 0, 0, 0, 0], 10e6],
      ['antigravity|gemini-3.8-flash-medium', 1, [0, 0, 7e6, 0, 0], 7e6],
      ['claude|claude-sonnet-5-5', 2, [0, 0, 0, 0, 5e6], 5e6],
    ]);
    expect(u.undetailed).toBe(1);
  });

  it('the share counts only the limit agent, over the limit spread across the period', () => {
    const h = history(tokens);
    const u = usage(h, 5);
    const start = new Date(2026, 10, 16).getTime();
    const end = Date.parse(at(20, 18)) + 1;
    expect(u.limited).toBe(15e6); // Claude Code: 10 mi of Opus + 5 mi of Sonnet; Antigravity's 7 mi stay out
    expect(u.usable).toBeCloseTo((10e6 * (end - start)) / DAY, 0);
    expect(u.share).toBeCloseTo(15e6 / u.usable!, 6);
    // Previous period, 11 to 15/11: 30 mi over 5 days of 10 mi.
    expect(u.limitedPrev).toBe(30e6);
    expect(u.usablePrev).toBeCloseTo(50e6, 0);
    expect(u.sharePrev).toBeCloseTo(0.6, 6);
  });

  it('the usable amount starts at the first run that recorded the token parts', () => {
    const late: FlowHistory['tokens'] = [
      [1, at(10), 'claude', null, null],
      [1, at(18, 8), 'claude', 'claude-opus-5-5', 5e6],
    ];
    const u = usage(history(late), 5);
    const from = new Date(2026, 10, 18).getTime();
    expect(u.usable).toBeCloseTo((10e6 * (Date.parse(at(20, 18)) + 1 - from)) / DAY, 0);
    // The previous period lies wholly before the parts were recorded: nothing to compare.
    expect(u.usablePrev).toBeNull();
    expect(u.sharePrev).toBeNull();
  });

  it('a project filter keeps each series in its color slot', () => {
    const all = usage(history(tokens), 5);
    const one = usage(history(tokens), 5, 1);
    expect(one.series.map((s) => [s.key, s.slot])).toEqual([
      ['claude|claude-opus-5-5', 0],
      ['claude|claude-sonnet-5-5', 2],
    ]);
    expect(one.series[0].values).toEqual([4e6, 0, 0, 0, 0]);
    expect(all.series.find((s) => s.key === 'claude|claude-sonnet-5-5')!.slot).toBe(2);
    const none = usage(history(tokens), 5, 'none');
    expect(none.series.map((s) => s.key)).toEqual(['claude|claude-opus-5-5', 'antigravity|gemini-3.8-flash-medium']);
  });

  it('a raw-sum run takes no color slot', () => {
    const first: FlowHistory['tokens'] = [
      [1, at(16), 'claude', null, null],
      [1, at(17), 'claude', 'claude-opus-5-5', 1e6],
    ];
    expect(usage(history(first), 5).series.map((s) => [s.key, s.slot])).toEqual([['claude|claude-opus-5-5', 0]]);
  });

  it('series past the fifth fold into "Outros", in the last slot', () => {
    const many: FlowHistory['tokens'] = Array.from({ length: 7 }, (_, i) => [1, at(17, 8 + i), 'ollama', `m${i}`, (i + 1) * 1e6] as [number, string, string, string, number]);
    const u = usage(history(many), 5);
    expect(u.series).toHaveLength(MAX_TOKEN_SERIES + 1);
    const other = u.series[u.series.length - 1];
    expect(other).toMatchObject({ key: OTHER_SERIES, agent: null, model: null, slot: MAX_TOKEN_SERIES, total: 13e6 });
  });

  it('without a limit, or from a server that sends no tokens, there is no share', () => {
    expect(usage(history(tokens, null), 5)).toMatchObject({ usable: null, share: null, usablePrev: null, sharePrev: null, limited: 15e6 });
    const older = { ...history([]) } as FlowHistory;
    delete older.tokens;
    delete older.tokenLimit;
    expect(usage(older, 5)).toMatchObject({ series: [], limited: 0, usable: null, share: null, undetailed: 0 });
  });
});

describe('the view (card #643)', () => {
  it('names a series by agent and model', () => {
    setLang('pt-BR');
    expect(tokenSeriesLabel({ key: 'claude|claude-opus-5-5', agent: 'claude', model: 'claude-opus-5-5' })).toBe('Claude Code · Opus 5.5');
    expect(tokenSeriesLabel({ key: 'claude|', agent: 'claude', model: null })).toBe('Claude Code · modelo padrão');
    expect(tokenSeriesLabel({ key: 'antigravity|gemini-3.8-flash-high', agent: 'antigravity', model: 'gemini-3.8-flash-high' })).toBe('Antigravity CLI · Gemini 3.8 Flash (high)');
    expect(tokenSeriesLabel({ key: 'ollama|qwen', agent: 'ollama', model: 'qwen' })).toBe('Ollama · qwen');
    expect(tokenSeriesLabel({ key: OTHER_SERIES, agent: null, model: null })).toBe('Outros');
    setLang('en');
    expect(tokenSeriesLabel({ key: OTHER_SERIES, agent: null, model: null })).toBe('Others');
    setLang('pt-BR');
  });

  it('the axis margin grows with the longest label and never shrinks under the default', () => {
    expect(leftMargin(['0', '5', '10'])).toBe(38);
    expect(leftMargin(['0', '150 mi'])).toBeGreaterThanOrEqual(6 * 6.5 + 10);
  });

  it('the view shows the KPI tile and the chart with the limit line', () => {
    const view = readFileSync(new URL('../src/ui/FlowView.tsx', import.meta.url), 'utf8');
    expect(view).toContain('<LimitTile');
    expect(view).toContain('kind="stackedColumns"');
    expect(view).toContain('refLine={refLine}');
    const css = readFileSync(new URL('../src/ui/styles.css', import.meta.url), 'utf8');
    expect(css).toMatch(/\.flow-ref-line \{[^}]*stroke-dasharray/);
  });
});

describe('/api/flow sends the tokens and the limit (card #643)', () => {
  it('weights each run, keeps raw-sum runs as null and estimates the limit from the readings', async () => {
    const ctx = makeContext();
    const s = ctx.service;
    const card = s.createCard({ title: 'Tokens' }, 'user', 'manual');
    const now = Date.now();
    const resetsAt = Math.floor((now + 2 * DAY) / 1000);
    const reading = (share: number, ms: number) => JSON.stringify({ fiveHour: null, sevenDay: { utilization: share, resetsAt, status: 'allowed' }, observedAt: new Date(ms).toISOString() });
    const ins = ctx.db.prepare(
      `INSERT INTO executions (card_id, started_at, status, agent, model, tokens_in, tokens_out, tokens_input, tokens_cache_write, tokens_cache_read, usage_start_json, usage_end_json)
       VALUES (?, ?, 'success', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const parts = { input: 1_000, cacheWrite: 200_000, cacheRead: 3_000_000, output: 40_000 };
    const eq = equivalentTokens(parts, s.tokenWeights);
    ins.run(card.id, new Date(now - 3 * HOUR).toISOString(), 'claude', 'claude-opus-5-5', 3_201_000, 40_000, 1_000, 200_000, 3_000_000, reading(0.1, now - 3.5 * HOUR), reading(0.2, now - 2 * HOUR));
    // Before the window: a raw-sum run inside it would leave the window out of the estimate.
    ins.run(card.id, new Date(now - 6 * DAY).toISOString(), null, null, 900, 100, null, null, null, null, null);
    ins.run(card.id, new Date(now - HOUR).toISOString(), 'gemini', 'gemini-3.8-flash-medium', 0, 0, 0, 0, 0, null, null);
    const app = await buildApp(ctx);
    const h = (await app.inject({ method: 'GET', url: '/api/flow' })).json() as FlowHistory;
    await app.close();
    expect(h.tokens!.map(([id, , agent, model, e]) => [id, agent, model, e])).toEqual([
      [card.id, 'claude', 'claude-opus-5-5', eq],
      [card.id, 'claude', null, null],
    ]);
    expect(h.tokenLimit).toMatchObject({ agent: 'claude', window: 'sevenDay', capacity: Math.round(eq / 0.2), samples: 1, otherPerDay: null });
    expect(h.tokenLimit!.current).toMatchObject({ utilization: 0.2, resetsAt });
  });

  it('takes the Board’s latest reading too, which may be newer than any run’s', async () => {
    const ctx = makeContext();
    const card = ctx.service.createCard({ title: 'Tokens' }, 'user', 'manual');
    const now = Date.now();
    const resetsAt = Math.floor((now + 2 * DAY) / 1000);
    ctx.db
      .prepare(`INSERT INTO executions (card_id, started_at, status, agent, model, tokens_in, tokens_out, tokens_input, tokens_cache_write, tokens_cache_read) VALUES (?, ?, 'success', 'claude', NULL, 10, 10, 10, 0, 0)`)
      .run(card.id, new Date(now - HOUR).toISOString());
    ctx.usage!.update({ unifiedWindows: { seven_day: { utilization: 0.25, resetsAt } } }, new Date(now - 60_000).toISOString());
    const app = await buildApp(ctx);
    const h = (await app.inject({ method: 'GET', url: '/api/flow' })).json() as FlowHistory;
    await app.close();
    // 10 input + 10 output × 5 = 60 eq. tokens, at 25% of the week.
    expect(h.tokenLimit).toMatchObject({ window: 'sevenDay', capacity: 240, perDay: Math.round(240 / 7), current: { utilization: 0.25 } });
  });
});
