/** Lines a board tile gives to the checklist: 6 items and the "+N" line of D33, now spent better (D147). */
export const TILE_CHECKLIST_LINES = 7;

/** One line of the checklist on a board tile: an item, or the count of the items hidden at that spot. */
export type TileChecklistLine<T> =
  | { kind: 'item'; index: number; item: T }
  /** `start` is the index of the first hidden item; `done` says every hidden item there is done. */
  | { kind: 'hidden'; start: number; count: number; done: boolean };

/**
 * Which checklist lines a board tile shows (card #478, D147). A list that fits in `maxLines` shows
 * whole. A longer one picks its items by priority: pending items first, then the ones closer to the
 * end of the list. The picked items keep the list's order, and each run of hidden items becomes one
 * "+N" line where it sits, which counts in `maxLines`; an item whose line would not fit is skipped,
 * and the next ones in priority still get their turn. A run of one hidden item shows the item itself,
 * since it takes the same line.
 */
export function tileChecklistLines<T extends { done: boolean }>(items: readonly T[], maxLines = TILE_CHECKLIST_LINES): TileChecklistLine<T>[] {
  const shown = items.map(() => items.length <= maxLines);
  if (items.length > maxLines) {
    const priority = items.map((_, i) => i).sort((a, b) => Number(items[a].done) - Number(items[b].done) || b - a);
    for (const i of priority) {
      shown[i] = true;
      if (lineCount(shown) > maxLines) shown[i] = false;
    }
  }
  const lines: TileChecklistLine<T>[] = [];
  for (let i = 0; i < items.length; ) {
    let end = i;
    while (end < items.length && !shown[end]) end++;
    if (end - i > 1) {
      lines.push({ kind: 'hidden', start: i, count: end - i, done: items.slice(i, end).every((x) => x.done) });
      i = end;
    } else {
      lines.push({ kind: 'item', index: i, item: items[i] });
      i++;
    }
  }
  return lines;
}

/** Lines the tile takes: one per shown item and one per run of hidden items. */
function lineCount(shown: readonly boolean[]): number {
  let n = 0;
  for (let i = 0; i < shown.length; i++) if (shown[i] || i === 0 || shown[i - 1]) n++;
  return n;
}
