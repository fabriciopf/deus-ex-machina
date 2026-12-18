import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { niceTicks, tickIndexes } from '../src/ui/FlowCharts';
import { FLOW_PERIODS, fmtDuration, parseFlowPrefs } from '../src/ui/FlowView';

describe('Acompanhamento view (card #408)', () => {
  it('count axes end on a clean number, in four or five steps', () => {
    expect(niceTicks(0)).toEqual([0, 1]);
    expect(niceTicks(4)).toEqual([0, 1, 2, 3, 4]);
    expect(niceTicks(108)).toEqual([0, 50, 100, 150]);
    expect(niceTicks(405)).toEqual([0, 200, 400, 600]);
    expect(niceTicks(17)).toEqual([0, 5, 10, 15, 20]);
  });

  it('labels at most seven days on the axis, always the last one', () => {
    expect(tickIndexes(0)).toEqual([]);
    expect(tickIndexes(5)).toEqual([0, 1, 2, 3, 4]);
    const many = tickIndexes(90);
    expect(many.length).toBeLessThanOrEqual(7);
    expect(many[many.length - 1]).toBe(89);
  });

  it('durations read in minutes, hours or days', () => {
    expect(fmtDuration(null)).toBe('—');
    expect(fmtDuration(20_000)).toBe('1 min');
    expect(fmtDuration(12 * 60_000)).toBe('12 min');
    expect(fmtDuration(2.1 * 3_600_000)).toBe('2,1 h');
    expect(fmtDuration(19 * 3_600_000)).toBe('19 h');
    expect(fmtDuration(69 * 3_600_000)).toBe('2,9 d');
  });

  it('remembers the period and the project, and falls back to 14 days of every project', () => {
    expect(parseFlowPrefs(null)).toEqual({ period: 14, app: null });
    expect(parseFlowPrefs('{nope')).toEqual({ period: 14, app: null });
    expect(parseFlowPrefs('{"period":30,"app":3}')).toEqual({ period: 30, app: 3 });
    expect(parseFlowPrefs('{"period":null,"app":"none"}')).toEqual({ period: null, app: 'none' });
    expect(parseFlowPrefs('{"period":13,"app":"x"}')).toEqual({ period: 14, app: null });
    expect([...FLOW_PERIODS]).toEqual([7, 14, 30, 90, null]);
  });

  it('the view is behind the menu and reads the history route', () => {
    const app = readFileSync(new URL('../src/ui/App.tsx', import.meta.url), 'utf8');
    expect(app).toContain("view === 'flow'");
    const view = readFileSync(new URL('../src/ui/FlowView.tsx', import.meta.url), 'utf8');
    expect(view).toContain("'/api/flow'");
  });

  it('uses the whole width of the window, with the number tiles stretched over the row (card #643)', () => {
    const css = readFileSync(new URL('../src/ui/styles.css', import.meta.url), 'utf8');
    const page = css.match(/\n\.flow-page \{([^}]*)\}/)?.[1] ?? '';
    expect(page).toMatch(/max-width: none;/);
    expect(page).not.toMatch(/max-width: \d/);
    expect(page).toMatch(/container: flow \/ inline-size;/);
    // The tiles split evenly by the page width: 1, 2, 4, then all in one row; never an auto-fill
    // grid, which left 7 + 1 at 1440 px.
    const steps = [...css.matchAll(/@container flow \(min-width: (\d+)px\) \{\s*\.flow-tiles \{\s*grid-template-columns: ([^;]+);/g)].map((m) => [Number(m[1]), m[2]]);
    expect(steps).toEqual([
      [350, 'repeat(2, minmax(0, 1fr))'],
      [710, 'repeat(4, minmax(0, 1fr))'],
      [8 * 170 + 7 * 10, 'repeat(auto-fit, minmax(170px, 1fr))'],
    ]);
    const tiles = css.match(/\n\.flow-tiles \{([^}]*)\}/)?.[1] ?? '';
    expect(tiles).toMatch(/grid-template-columns: minmax\(0, 1fr\);/);
    expect(css).not.toMatch(/\.flow-tiles \{[^}]*auto-fill/);
  });
});
