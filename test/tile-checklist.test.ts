import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { STATUSES, showsChecklistOnTile, type Status } from '../src/shared/domain';
import { translate } from '../src/ui/i18n';
import { TILE_CHECKLIST_LINES, tileChecklistLines, type TileChecklistLine } from '../src/ui/tile-checklist';

const item = { text: 'passo', done: false };

/** A checklist from a pattern: "x" is a done item, "." a pending one; the text is the 1-based position. */
const list = (pattern: string) => [...pattern].map((c, i) => ({ text: String(i + 1), done: c === 'x' }));

/** The tile's lines as text: an item is its position (with ✓ when done), a hidden run is "+N" ("+N✓" when all done). */
const render = (lines: TileChecklistLine<{ text: string; done: boolean }>[]) =>
  lines.map((l) => (l.kind === 'item' ? l.item.text + (l.item.done ? '✓' : '') : `+${l.count}${l.done ? '✓' : ''}`)).join(' ');

describe('which checklist items the board tile shows (card #478, D147)', () => {
  it('spends the 7 lines of before: 6 items and the "+N" line', () => {
    expect(TILE_CHECKLIST_LINES).toBe(7);
  });

  it('shows a list that fits whole and in order, 7 items included (before: 6 and "+1 item")', () => {
    expect(render(tileChecklistLines(list('x.x.x.x')))).toBe('1✓ 2 3✓ 4 5✓ 6 7✓');
    expect(tileChecklistLines([])).toEqual([]);
  });

  it('keeps the pending items at the end and hides the done ones at the start', () => {
    // Before: 1 to 6, all done, and "+6 itens" over the three pending ones.
    expect(render(tileChecklistLines(list('xxxxxxxxx...')))).toBe('+6✓ 7✓ 8✓ 9✓ 10 11 12');
  });

  it('a pending item at the start stays, and the hidden done ones are counted where they sit', () => {
    expect(render(tileChecklistLines(list('.xxxxxxxxx')))).toBe('1 +4✓ 6✓ 7✓ 8✓ 9✓ 10✓');
  });

  it('with more pending items than lines, the ones closer to the end win', () => {
    expect(render(tileChecklistLines(list('..........')))).toBe('+4 5 6 7 8 9 10');
    expect(render(tileChecklistLines(list('.........x')))).toBe('+4 5 6 7 8 9 10✓');
  });

  it('pending items spread among done ones never take more than the 7 lines', () => {
    expect(render(tileChecklistLines(list('.x.x.x.x.x.x')))).toBe('+6 7 8✓ 9 10✓ 11 12✓');
  });

  it('a lone hidden item shows itself instead of "+1", since it takes the same line', () => {
    const lines = tileChecklistLines(list('xxxxxxx.'));
    expect(lines.some((l) => l.kind === 'hidden' && l.count === 1)).toBe(false);
    expect(render(lines)).toBe('+2✓ 3✓ 4✓ 5✓ 6✓ 7✓ 8');
  });

  it('for any list: at most 7 lines, every item once and in order, no "+1"', () => {
    let seed = 478;
    const random = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (let run = 0; run < 500; run++) {
      const items = Array.from({ length: Math.floor(random() * 30) }, (_, i) => ({ text: String(i + 1), done: random() < 0.5 }));
      const lines = tileChecklistLines(items);
      expect(lines.length).toBeLessThanOrEqual(TILE_CHECKLIST_LINES);
      if (items.length <= TILE_CHECKLIST_LINES) expect(lines.every((l) => l.kind === 'item')).toBe(true);
      const covered: number[] = [];
      for (const l of lines) {
        if (l.kind === 'item') covered.push(l.index);
        else {
          expect(l.count).toBeGreaterThan(1);
          expect(l.done).toBe(items.slice(l.start, l.start + l.count).every((x) => x.done));
          for (let i = l.start; i < l.start + l.count; i++) covered.push(i);
        }
      }
      expect(covered).toEqual(items.map((_, i) => i));
      // The last pending item is always on the tile.
      const lastPending = items.map((x) => x.done).lastIndexOf(false);
      if (lastPending >= 0) expect(lines.some((l) => l.kind === 'item' && l.index === lastPending)).toBe(true);
    }
  });

  it('the hidden line says when everything hidden there is done, in the three languages', () => {
    expect(translate('pt-BR', 'board.tile.moreDoneItems', { count: 4 })).toBe('+4 itens feitos');
    expect(translate('en', 'board.tile.moreDoneItems', { count: 4 })).toBe('+4 done items');
    expect(translate('es', 'board.tile.moreDoneItems', { count: 4 })).toBe('+4 ítems hechos');
    expect(translate('pt-BR', 'board.tile.moreItems', { count: 4 })).toBe('+4 itens');
  });

  it('the tile draws the checklist from tileChecklistLines, no longer from the first 6 items', () => {
    const tile = readFileSync(new URL('../src/ui/CardTile.tsx', import.meta.url), 'utf8');
    expect(tile).toMatch(/tileChecklistLines\(card\.checklist\)/);
    expect(tile).not.toMatch(/checklist\.slice\(/);
    expect(tile).not.toMatch(/board\.tile\.moreItem'/);
  });
});

describe('checklist on the board tile (D49)', () => {
  it('is hidden in "Em revisão" and "Concluída"', () => {
    expect(showsChecklistOnTile({ status: 'review', checklist: [item] })).toBe(false);
    expect(showsChecklistOnTile({ status: 'done', checklist: [item] })).toBe(false);
  });

  it('is shown in every other list that has items', () => {
    const others = STATUSES.filter((s: Status) => s !== 'review' && s !== 'done');
    expect(others.length).toBeGreaterThan(0);
    for (const status of others) expect(showsChecklistOnTile({ status, checklist: [item] })).toBe(true);
  });

  it('is not shown when the checklist is empty', () => {
    expect(showsChecklistOnTile({ status: 'running', checklist: [] })).toBe(false);
  });
});
