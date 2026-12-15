// The Board's address names what the screen shows (card #576, D148): `?card=N` opens that card and
// `?view=<view>` that view. So a link to a card opens in another tab like any link, a reload keeps the
// card open, and the address bar can be copied and sent. The old `#card=N` (card #335) still opens a card.

import { MENU_VIEWS, TAB_VIEWS, type View } from './main-menu';

export const CARD_PARAM = 'card';
export const VIEW_PARAM = 'view';

const VIEWS: readonly View[] = [...TAB_VIEWS, ...MENU_VIEWS];
const LEGACY_HASH = '#card=';

/** A card number as written in an address: "574", or "#574" when someone pasted the reference as it reads. */
function parseCardId(raw: string | null): number | null {
  if (raw === null) return null;
  const value = raw.startsWith('#') ? raw.slice(1) : raw;
  if (!/^[1-9]\d*$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : null;
}

/** Address of a card on the Board: following it (in this tab or another) opens the card. */
export function cardHref(id: number): string {
  return `?${CARD_PARAM}=${id}`;
}

/** What an address asks the screen to show; null where it says nothing (or nothing valid). */
export interface Place {
  cardId: number | null;
  view: View | null;
}

/**
 * Reads `?card=N`, `?view=<view>` and the old `#card=N`. The hash wins over the query: it changes
 * without a reload, so when both are there it is the newer of the two.
 */
export function placeFromLocation(search: string, hash = ''): Place {
  const params = new URLSearchParams(search);
  const fromHash = hash.startsWith(LEGACY_HASH) ? parseCardId(hash.slice(LEGACY_HASH.length)) : null;
  const view = params.get(VIEW_PARAM);
  return {
    cardId: fromHash ?? parseCardId(params.get(CARD_PARAM)),
    view: view !== null && VIEWS.includes(view as View) ? (view as View) : null,
  };
}

/**
 * The address for what the screen shows now: `card` and `view` set or removed (the board is the
 * default view and goes unnamed), every other param and hash kept, and a `#card=N` dropped once read.
 */
export function addressFor(location: { pathname: string; search: string; hash: string }, shown: { cardId: number | null; view: View }): string {
  const params = new URLSearchParams(location.search);
  if (shown.view === 'board') params.delete(VIEW_PARAM);
  else params.set(VIEW_PARAM, shown.view);
  if (shown.cardId === null) params.delete(CARD_PARAM);
  else params.set(CARD_PARAM, String(shown.cardId));
  const query = params.toString();
  const hash = location.hash.startsWith(LEGACY_HASH) ? '' : location.hash;
  return location.pathname + (query ? `?${query}` : '') + hash;
}

interface ClickLike {
  button: number;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  preventDefault(): void;
}

/**
 * A click the browser should treat as "open elsewhere": Ctrl or Cmd (new tab), Shift (new window) or a
 * button other than the main one (the middle button opens a new tab). Alt is left out: on a link it downloads.
 */
export function opensElsewhere(e: Omit<ClickLike, 'preventDefault'>): boolean {
  return e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0;
}

/** Opens a card in a new tab, for the clickable things that are not links (the cards of the board, list rows). */
export function openCardInNewTab(id: number): void {
  window.open(cardHref(id), '_blank', 'noopener');
}

/**
 * Click handlers for something that opens a card but cannot be a link (a draggable card, a row): a
 * plain click opens it here, Ctrl/Cmd/Shift-click and the middle button in a new tab, like a link.
 */
export function cardClickHandlers(id: number, open: (id: number) => void) {
  return {
    onClick: (e: ClickLike) => {
      if (opensElsewhere(e)) {
        e.preventDefault();
        openCardInNewTab(id);
      } else open(id);
    },
    onAuxClick: (e: ClickLike) => {
      if (e.button !== 1) return;
      e.preventDefault();
      openCardInNewTab(id);
    },
    // The middle button pressed outside a link starts the browser's autoscroll, which swallows the click.
    onMouseDownCapture: (e: ClickLike) => {
      if (e.button === 1) e.preventDefault();
    },
  };
}
