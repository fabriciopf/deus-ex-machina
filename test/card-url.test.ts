import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { addressFor, cardClickHandlers, cardHref, opensElsewhere, placeFromLocation } from '../src/ui/card-url';
import { helpTips } from '../src/ui/help';
import { LANGS, translate } from '../src/ui/i18n';
import { markdownToHtml, setBoardRefs, setCardLinks } from '../src/ui/markdown';

// Card #576 (D148): the address names the open card and the view, so a link to a card opens in another tab.

const UI_DIR = path.join(__dirname, '..', 'src', 'ui');
const loc = (search: string, hash = '', pathname = '/') => ({ pathname, search, hash });

describe('card address (?card=N)', () => {
  it('round-trips the id through the query', () => {
    expect(cardHref(574)).toBe('?card=574');
    expect(placeFromLocation(cardHref(574)).cardId).toBe(574);
  });

  it('takes the reference as it reads, #574, when the # was encoded', () => {
    expect(placeFromLocation('?card=%23574').cardId).toBe(574);
  });

  it('ignores values that do not name a card', () => {
    for (const search of ['', '?card=', '?card=0', '?card=012', '?card=abc', '?card=3x', '?card=-1', '?cards=3', '?card=99999999999999999999', '?card=%23']) {
      expect(placeFromLocation(search).cardId, search).toBeNull();
    }
  });

  it('still opens the old #card=N of the toast (card #335), and the hash wins over the query', () => {
    expect(placeFromLocation('', '#card=335').cardId).toBe(335);
    expect(placeFromLocation('?card=5', '#card=7').cardId).toBe(7);
    expect(placeFromLocation('?card=5', '#card=x').cardId).toBe(5);
    expect(placeFromLocation('', '#335').cardId).toBeNull();
  });

  it('reads a view only when it is one of the Board views', () => {
    expect(placeFromLocation('?view=settings').view).toBe('settings');
    expect(placeFromLocation('?view=today&card=3')).toEqual({ cardId: 3, view: 'today' });
    expect(placeFromLocation('?view=nope').view).toBeNull();
    expect(placeFromLocation('?view=').view).toBeNull();
    expect(placeFromLocation('').view).toBeNull();
  });
});

describe('addressFor (the address follows the screen)', () => {
  it('names the open card and a view other than the board', () => {
    expect(addressFor(loc(''), { cardId: 574, view: 'board' })).toBe('/?card=574');
    expect(addressFor(loc(''), { cardId: null, view: 'automations' })).toBe('/?view=automations');
    expect(addressFor(loc(''), { cardId: 9, view: 'archived' })).toBe('/?view=archived&card=9');
  });

  it('removes them when the card closes and the board comes back', () => {
    expect(addressFor(loc('?view=flow&card=9'), { cardId: null, view: 'board' })).toBe('/');
  });

  it('keeps every other param, the path and a hash that is not a card', () => {
    expect(addressFor(loc('?lang=en&card=1', '#top', '/board'), { cardId: 2, view: 'board' })).toBe('/board?lang=en&card=2#top');
  });

  it('drops the old #card=N once it is read', () => {
    expect(addressFor(loc('', '#card=335'), { cardId: 335, view: 'board' })).toBe('/?card=335');
  });

  it('gives back the address unchanged when it already says what is shown (no history write)', () => {
    const here = loc('?view=today&card=12');
    expect(addressFor(here, placeFromLocation(here.search) as { cardId: number; view: 'today' })).toBe('/?view=today&card=12');
  });
});

describe('a click that opens a card elsewhere', () => {
  const click = (over: Partial<{ button: number; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }> = {}) => ({
    button: 0,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    preventDefault: vi.fn(),
    ...over,
  });

  afterEach(() => vi.unstubAllGlobals());

  it('is Ctrl, Cmd, Shift or a button other than the main one; Alt is not (it downloads a link)', () => {
    expect(opensElsewhere(click())).toBe(false);
    expect(opensElsewhere(click({ ctrlKey: true }))).toBe(true);
    expect(opensElsewhere(click({ metaKey: true }))).toBe(true);
    expect(opensElsewhere(click({ shiftKey: true }))).toBe(true);
    expect(opensElsewhere(click({ button: 1 }))).toBe(true);
    expect(opensElsewhere({ ...click(), altKey: true } as ReturnType<typeof click>)).toBe(false);
  });

  it('on a card of the board or a row: plain click opens here, Ctrl-click and the middle button in a new tab', () => {
    const open = vi.fn();
    const windowOpen = vi.fn();
    vi.stubGlobal('window', { open: windowOpen });
    const h = cardClickHandlers(574, open);

    h.onClick(click());
    expect(open).toHaveBeenCalledWith(574);
    expect(windowOpen).not.toHaveBeenCalled();

    const ctrl = click({ ctrlKey: true });
    h.onClick(ctrl);
    expect(windowOpen).toHaveBeenLastCalledWith('?card=574', '_blank', 'noopener');
    expect(ctrl.preventDefault).toHaveBeenCalled();

    const middle = click({ button: 1 });
    h.onAuxClick(middle);
    expect(windowOpen).toHaveBeenCalledTimes(2);
    expect(middle.preventDefault).toHaveBeenCalled();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('leaves the right button to the browser, and stops the autoscroll of the middle one', () => {
    const windowOpen = vi.fn();
    vi.stubGlobal('window', { open: windowOpen });
    const h = cardClickHandlers(1, vi.fn());
    const right = click({ button: 2 });
    h.onAuxClick(right);
    h.onMouseDownCapture(right);
    expect(windowOpen).not.toHaveBeenCalled();
    expect(right.preventDefault).not.toHaveBeenCalled();
    const middle = click({ button: 1 });
    h.onMouseDownCapture(middle);
    expect(middle.preventDefault).toHaveBeenCalled();
    const left = click();
    h.onMouseDownCapture(left);
    expect(left.preventDefault).not.toHaveBeenCalled();
  });
});

describe('links to cards in the screen', () => {
  it('a #N in a text is a real link to the card address', () => {
    setBoardRefs({ highestCardId: 1000 });
    setCardLinks([]);
    expect(markdownToHtml('veio do #574')).toContain('<a href="?card=574" class="card-ref" data-card-id="574">#574</a>');
  });

  it('no view opens a card through a plain onClick: a link (CardLink) or cardClickHandlers instead', () => {
    const files = fs.readdirSync(UI_DIR).filter((f) => f.endsWith('.tsx'));
    const offenders: string[] = [];
    for (const file of files) {
      const source = fs.readFileSync(path.join(UI_DIR, file), 'utf8');
      for (const m of source.matchAll(/onClick=\{\(\) => (?:props\.)?(?:onOpen|onOpenCard|setOpenId)\(/g)) offenders.push(`${file}: ${m[0]}`);
    }
    expect(offenders).toEqual([]);
  });

  it('the views that list cards use the link or the handlers', () => {
    const uses = (file: string, what: string) => fs.readFileSync(path.join(UI_DIR, file), 'utf8').includes(what);
    for (const file of ['CardModal.tsx', 'UnseenChip.tsx', 'PublishBanner.tsx', 'UpdateBanner.tsx', 'ImportView.tsx', 'AutomationsView.tsx']) {
      expect(uses(file, '<CardLink'), file).toBe(true);
    }
    for (const file of ['Board.tsx', 'TodayView.tsx', 'FlowView.tsx', 'App.tsx']) {
      expect(uses(file, 'cardClickHandlers('), file).toBe(true);
    }
  });

  it('the help panel tells about it in the three languages', () => {
    for (const lang of LANGS) {
      const tip = translate(lang, 'app.help.tip.newTab');
      expect(tip, lang).toContain('?card=N');
      expect(tip, lang).toMatch(/Ctrl/);
    }
    expect(helpTips().length).toBe(5);
  });
});
