import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { setBranches } from './branch-status';
import type { Card, CardSummary, Status } from '../shared/domain';
import { statusLabel, t } from './i18n';
import { LanguageMenu } from './LanguageMenu';
import { ActionButton } from './ActionButton';
import { api, useServerEvents, type BoardData } from './api';
import { Board, navigationGrid, readCollapsed } from './Board';
import { CardModal } from './CardModal';
import { setBoardRefs } from './markdown';
import { chimeFor, electRingerTab, playChime, ring, unlockOnFirstGesture } from './chime';
import { COLUMN_TOAST_LINGER_MS, COLUMN_TOAST_MS, columnToastFor } from './column-toast';
import { addressFor, cardClickHandlers, cardHref, opensElsewhere, placeFromLocation } from './card-url';
import { MonitorIcon, MoonIcon, PauseIcon, PlayIcon, SoundOffIcon, SoundOnIcon, SunIcon } from './HeaderIcons';
import { AutomationsView } from './AutomationsView';
import { FlowView } from './FlowView';
import { ImportView } from './ImportView';
import { MainMenu } from './MainMenu';
import type { View } from './main-menu';
import { FILTERS_STORE_KEY, countByStatus, filterCards, hasActiveFilter, parseFilters, pruneFilters, type BoardFilters } from './board-filters';
import { FilterBar } from './FilterBar';
import { MODAL_SETTLE_MS, nextInColumn } from './next-card';
import { SettingsView } from './SettingsView';
import { TodayView, pendingBadgeText, pendingTabLabel, pendingViewName, showPendingTab, todayItems } from './TodayView';
import { SORT_STORE_KEYS, parseSort, type CardSort } from './card-sort';
import { PublishBanner, publishLevel, publishVisible } from './PublishBanner';
import type { Notice } from './notices';
import { antigravityConcurrencyValue, antigravityTitle, concurrencyTitle, concurrencyValue, showRunnerPill } from './runner-label';
import { AntigravityConcurrencySelect, CodexConcurrencySelect, ConcurrencySelect, GatewayConcurrencySelect } from './ConcurrencySelect';
import { fallbackText } from './runner-label';
import { UnseenChip } from './UnseenChip';
import { UsageChip } from './UsageChip';
import { AgentMark } from './AgentIcon';
import { AgendaBanner, AgendaChip, useNow } from './AgendaChip';
import { currentEvents } from '../shared/agenda';
import { InboxBanner, useInboxPending } from './InboxBanner';
import { AutomationChip } from './AutomationChip';
import { UpdateBanner, useUiUpdate } from './UpdateBanner';
import { SelfUpdateBanner, readDismissed } from './SelfUpdateBanner';
import { selfUpdateView } from './self-update-view';
import { BannerDock } from './BannerDock';
import { HelpButton } from './HelpButton';
import { setDefaultAgent } from './default-agent';
import { isHelpKey } from './help';
import { PRODUCT_NAME } from '../shared/brand';

type Theme = 'system' | 'light' | 'dark';

const themeLabel = (theme: Theme) => t(`app.theme.${theme}`);
const NEXT_THEME: Record<Theme, Theme> = { system: 'light', light: 'dark', dark: 'system' };
/** While runs report progress, the board reloads at most this often, so the tokens on a running card move (D105). */
const PROGRESS_RELOAD_MS = 15000;

function readStore(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStore(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage unavailable: preference lasts only this tab */
  }
}

export function App() {
  const [data, setData] = useState<BoardData | null>(null);
  const [archived, setArchived] = useState<CardSummary[]>([]);
  // The address names the view and the open card (card #576, D148); without a view in it, the last one used.
  const [view, setView] = useState<View>(() => placeFromLocation(window.location.search, window.location.hash).view ?? ((readStore('cb:view') as View) || 'board'));
  const [openId, setOpenId] = useState<number | null>(() => placeFromLocation(window.location.search, window.location.hash).cardId);
  // The card the modal moved on to after an approval or archive: it opens with its buttons briefly locked (card #165).
  const [advancedTo, setAdvancedTo] = useState<number | null>(null);
  const [focusId, setFocusId] = useState<number | null>(null);
  const [quickAdd, setQuickAdd] = useState<Status | null>(null);
  // The header's help panel (card #181).
  const [helpOpen, setHelpOpen] = useState(false);
  // The header's unread cards panel (card #350).
  const [unseenOpen, setUnseenOpen] = useState(false);
  // Version put off with "Depois" on the strip of the update from the remote (D89).
  const [selfUpdateDismissed, setSelfUpdateDismissed] = useState<string | null>(readDismissed);
  // `card`: the toast names a card and links to it (card #335).
  const [toast, setToast] = useState<{ msg: string; error: boolean; card?: { id: number; label: string } } | null>(null);
  const [theme, setTheme] = useState<Theme>(() => (readStore('cb:theme') as Theme) || 'system');
  const [sound, setSound] = useState<boolean>(() => readStore('cb:sound') !== 'off');
  const [filters, setFilters] = useState<BoardFilters>(() => parseFilters(readStore(FILTERS_STORE_KEY)));
  // Order of the cards, one per view (card #152).
  const [boardSort, setBoardSort] = useState<CardSort>(() => parseSort('board', readStore(SORT_STORE_KEYS.board)));
  const [todaySort, setTodaySort] = useState<CardSort>(() => parseSort('today', readStore(SORT_STORE_KEYS.today)));
  // Bumped by the server when an automation changes, so the Automações view reloads (D72).
  const [automationsTick, setAutomationsTick] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const toastTimer = useRef<number>(0);

  const notify = useCallback((msg: string, error = false) => {
    setToast({ msg, error });
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), error ? 6000 : 3000);
  }, []);

  // A card the system moved into a list that needs the user, with a link that opens it (card #335).
  const notifyCard = useCallback((msg: string, card: { id: number; label: string }) => {
    setToast({ msg, error: false, card });
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), COLUMN_TOAST_MS);
  }, []);

  // While the pointer is over a toast with a link it stays up, so the click does not race the timer.
  const holdToast = () => window.clearTimeout(toastTimer.current);
  const releaseToast = () => {
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), COLUMN_TOAST_LINGER_MS);
  };

  const load = useCallback(async () => {
    try {
      const board = await api.get<BoardData>('/api/board');
      setDefaultAgent(board.defaultAgent);
      // Before the state change, so the card texts it renders already tell a PR #N from a card (card #449).
      setBoardRefs({
        highestCardId: board.cards.reduce((max, c) => Math.max(max, c.id), board.highestCardId ?? 0),
        links: board.cards.flatMap((c) => (c.links ?? []).map((l) => l.value)),
      });
      setBranches(board.branches);
      setData(board);
      if (view === 'archived') setArchived((await api.get<BoardData>('/api/board?archived=1')).cards);
    } catch (err) {
      notify(t('app.server.unreachable', { error: (err as Error).message }), true);
    }
  }, [notify, view]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    writeStore('cb:view', view);
  }, [view]);

  // The address follows the screen: `?card=N` while a card is open, `?view=...` off the board (card #576,
  // D148). It replaces the history entry instead of adding one, so Back still leaves the Board and never
  // walks through every card opened (nor lands on a card that no longer exists and closes again).
  useEffect(() => {
    const here = window.location.pathname + window.location.search + window.location.hash;
    const next = addressFor(window.location, { cardId: openId, view });
    if (next !== here) history.replaceState(history.state, '', next);
  }, [openId, view]);

  // A change of the address without a reload (the old `#card=N` of card #335, Back and Forward across a
  // hash) shows what it names. A view it does not name stays as it is.
  useEffect(() => {
    const follow = () => {
      const place = placeFromLocation(window.location.search, window.location.hash);
      setOpenId(place.cardId);
      if (place.view) setView(place.view);
    };
    window.addEventListener('hashchange', follow);
    window.addEventListener('popstate', follow);
    return () => {
      window.removeEventListener('hashchange', follow);
      window.removeEventListener('popstate', follow);
    };
  }, []);

  // Items in "Minhas pendências"; null until the board loads.
  const pendingCount = data ? todayItems(data.cards).length : null;

  // With nothing pending the tab is gone (card #170), so the view goes back to the board.
  useEffect(() => {
    if (view === 'today' && pendingCount === 0) setView('board');
  }, [view, pendingCount]);

  useEffect(() => {
    writeStore('cb:sound', sound ? 'on' : 'off');
  }, [sound]);

  useEffect(() => {
    unlockOnFirstGesture();
    electRingerTab();
    // The preference is per browser: a toggle in another tab applies here too.
    const onStorage = (e: StorageEvent) => {
      if (e.key === 'cb:sound') setSound(e.newValue !== 'off');
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const toggleSound = () => {
    const next = !sound;
    setSound(next);
    // A sample on the way in, which also unlocks audio in this tab.
    if (next) playChime('waiting');
  };

  useEffect(() => {
    if (theme === 'system') document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', theme);
    writeStore('cb:theme', theme);
  }, [theme]);

  // Coalesce bursts of server events into one reload.
  const reloadTimer = useRef<number>(0);
  const progressTimer = useRef<number>(0);
  const cardsRef = useRef<CardSummary[]>([]);
  cardsRef.current = data?.cards ?? [];
  const soundRef = useRef(sound);
  soundRef.current = sound;
  const uiUpdate = useUiUpdate();
  useServerEvents((msg) => {
    if (msg.type === 'execution.progress') {
      // The tokens on a running card's cover grow with each step: refresh the board at most once per
      // PROGRESS_RELOAD_MS while runs report progress (card #204, D105).
      if (!progressTimer.current) {
        progressTimer.current = window.setTimeout(() => {
          progressTimer.current = 0;
          void load();
        }, PROGRESS_RELOAD_MS);
      }
      return;
    }
    if (msg.type === 'automations.changed') {
      setAutomationsTick((t) => t + 1);
      return;
    }
    // The history of runs shows each card's state; a reconnect means the server may have restarted.
    if (msg.type === 'card.changed' || msg.type === 'reconnected') setAutomationsTick((t) => t + 1);
    // A publication swapped the screen on disk, or the server is back from a restart (D51).
    if (msg.type === 'ui.updated' || msg.type === 'reconnected') uiUpdate.check();
    const kind = chimeFor(msg);
    if (kind) {
      if (soundRef.current) ring(kind);
      const card = cardsRef.current.find((c) => c.id === msg.cardId);
      const title = card ? `#${card.id} ${card.title}` : t('app.notification.card', { id: String(msg.cardId) });
      const to = msg.data?.to;
      const body =
        to === 'review' ? t('app.notification.review') : to === 'waiting_third_party' ? t('app.notification.thirdParty') : t('app.notification.needsYou');
      if ('Notification' in window && Notification.permission === 'granted' && document.visibilityState !== 'visible') {
        // The chime already rang: keep the system notification quiet.
        new Notification(body, { body: title, tag: `card-${msg.cardId}`, silent: soundRef.current });
      }
    }
    const toastTo = columnToastFor(msg);
    if (toastTo && typeof msg.cardId === 'number') {
      const card = cardsRef.current.find((c) => c.id === msg.cardId);
      const label = card ? `#${card.id} ${card.title}` : t('app.notification.card', { id: String(msg.cardId) });
      notifyCard(t('app.toast.cardMoved', { list: statusLabel(toastTo) }), { id: msg.cardId, label });
    }
    window.clearTimeout(reloadTimer.current);
    reloadTimer.current = window.setTimeout(() => void load(), 150);
  });

  useEffect(() => {
    writeStore(FILTERS_STORE_KEY, JSON.stringify(filters));
  }, [filters]);

  useEffect(() => writeStore(SORT_STORE_KEYS.board, JSON.stringify(boardSort)), [boardSort]);
  useEffect(() => writeStore(SORT_STORE_KEYS.today, JSON.stringify(todaySort)), [todaySort]);

  // A stored app, label or repository that no longer exists would filter the board by an option the select cannot show.
  useEffect(() => {
    if (!data) return;
    const appIds = new Set(data.apps.filter((a) => !a.archived).map((a) => String(a.id)));
    const labelIds = new Set(data.labels.map((l) => String(l.id)));
    const repositoryIds = new Set((data.repositories ?? []).map((x) => String(x.id)));
    setFilters((prev) => pruneFilters(prev, appIds, labelIds, repositoryIds));
  }, [data]);

  const filtered = useMemo(() => filterCards(data?.cards ?? [], filters), [data, filters]);

  // Column counters read "shown/total" while a search or filter is on (card #108).
  const totals = useMemo(() => (data && hasActiveFilter(filters) ? countByStatus(data.cards) : undefined), [data, filters]);

  // Header badge: "6 de 67" while a search or filter hides part of the pending items (card #322).
  const pendingBadge =
    pendingCount === null ? '' : pendingBadgeText(todayItems(filtered).length, pendingCount, hasActiveFilter(filters));

  const move = useCallback(
    async (card: Card | CardSummary, status: Status, position?: number) => {
      // A move never changes the owner, not even into "Pronta para o Claude" (D86).
      try {
        await api.post(`/api/cards/${card.id}/move`, { status, position });
      } catch (err) {
        notify((err as Error).message, true);
      }
      await load();
    },
    [load, notify],
  );

  // Global shortcuts: n new card, / search, arrows move the focus, ? help, Esc closes.
  // The list the user sees is SHORTCUT_GROUPS in help.ts: a new shortcut goes there too.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      const typing = !!target.closest('input, textarea, select, [contenteditable]');
      if (e.key === 'Escape') {
        if (helpOpen) setHelpOpen(false);
        else if (unseenOpen) setUnseenOpen(false);
        else if (openId !== null) setOpenId(null);
        else if (typing) (target as HTMLElement).blur();
        else setQuickAdd(null);
        return;
      }
      if (openId === null && isHelpKey(e, typing)) {
        e.preventDefault();
        setHelpOpen(!helpOpen);
        return;
      }
      // With the help open, the keys stay out of the board behind it.
      if (typing || openId !== null || helpOpen || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === 'n') {
        e.preventDefault();
        setView('board');
        setQuickAdd('backlog');
      } else if (e.key === '/') {
        e.preventDefault();
        searchRef.current?.focus();
      } else if (view === 'board' && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
        e.preventDefault();
        const grid = navigationGrid(filtered, readCollapsed(), boardSort);
        let col = grid.findIndex((ids) => focusId !== null && ids.includes(focusId));
        let row = col >= 0 ? grid[col].indexOf(focusId!) : 0;
        if (col < 0) {
          col = grid.findIndex((ids) => ids.length > 0);
          row = 0;
        } else if (e.key === 'ArrowDown') row = Math.min(row + 1, grid[col].length - 1);
        else if (e.key === 'ArrowUp') row = Math.max(row - 1, 0);
        else {
          const step = e.key === 'ArrowRight' ? 1 : -1;
          let next = col + step;
          while (next >= 0 && next < grid.length && grid[next].length === 0) next += step;
          if (next >= 0 && next < grid.length) {
            col = next;
            row = Math.min(row, grid[col].length - 1);
          }
        }
        const id = col >= 0 ? grid[col][row] : undefined;
        if (id !== undefined) {
          setFocusId(id);
          document.querySelector<HTMLElement>(`[data-card-id="${id}"]`)?.focus();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [openId, filtered, focusId, view, boardSort, helpOpen, unseenOpen]);

  const runner = data?.runner;
  const readyCount = data ? data.cards.filter((c) => c.status === 'ready').length : 0;
  const agendaNow = useNow(30000);
  const ongoing = data?.agenda?.available ? currentEvents(data.agenda.events, agendaNow) : [];
  const inbox = useInboxPending(data?.slack, data?.mail);

  // Board-wide notices for the strip at the foot (card #173): each with its level; the dock shows errors
  // first, then warnings, then info. Within a level, the order below.
  const notices: Notice[] = [];
  const publish = data?.publish ?? null;
  const held = !!runner?.held;
  if (publishVisible(publish, held)) {
    notices.push({
      key: 'publish',
      level: publishLevel(publish, held),
      node: <PublishBanner publish={publish} held={held} running={runner?.running ?? 0} onOpen={(id) => setOpenId(id)} notify={notify} reload={load} />,
    });
  }
  if (runner?.paused) {
    notices.push({
      key: 'paused',
      level: 'warning',
      node: <div className="banner warning">{t('app.banner.paused', { ready: statusLabel('ready') })}</div>,
    });
  }
  // The default agent at its limit and the alternative in use (D144): stays while the swap lasts.
  if (runner?.fallback) {
    notices.push({
      key: 'fallback',
      level: 'warning',
      node: (
        <div className="banner warning" role="status" aria-label={t('settings.fb.aria')}>
          {fallbackText(runner.fallback)}{' '}
          <button
            type="button"
            className="btn link small"
            onClick={() => {
              try {
                localStorage.setItem('cb:settings-tab', 'agents');
              } catch {
                /* storage unavailable: settings open on their last tab */
              }
              setView('settings');
            }}
          >
            {t('settings.fb.settings')}
          </button>
        </div>
      ),
    });
  }
  if (!runner?.paused && runner?.concurrency?.mode === 'fixed' && runner.concurrency.limit === 0 && readyCount > 0) {
    notices.push({
      key: 'zero',
      level: 'warning',
      node: (
        <div className="banner warning">
          {t('app.banner.zero', { ready: statusLabel('ready'), count: readyCount })}
        </div>
      ),
    });
  }
  if (!runner?.paused && runner?.concurrency?.mode === 'auto' && (runner.concurrency.limit ?? Infinity) <= (runner.claudeRunning ?? runner.running) && readyCount > 0) {
    notices.push({
      key: 'auto',
      level: 'warning',
      node: (
        <div className="banner warning">
          {t('app.banner.auto', { ready: statusLabel('ready'), count: readyCount, limit: String(runner.concurrency.limit), reason: runner.concurrency.reason })}
        </div>
      ),
    });
  }
  const selfUpdate = data?.selfUpdate ?? null;
  const selfUpdateNotice = selfUpdateView(selfUpdate, selfUpdateDismissed, runner?.running ?? 0);
  if (selfUpdate && selfUpdateNotice) {
    notices.push({
      key: 'self-update',
      level: selfUpdateNotice.level,
      node: (
        <SelfUpdateBanner
          state={selfUpdate}
          running={runner?.running ?? 0}
          notify={notify}
          reload={load}
          onDismiss={() => setSelfUpdateDismissed(readDismissed())}
        />
      ),
    });
  }
  if (uiUpdate.update) {
    notices.push({ key: 'update', level: 'info', node: <UpdateBanner update={uiUpdate.update} dismiss={uiUpdate.dismiss} onOpen={(id) => setOpenId(id)} /> });
  }
  if (ongoing.length > 0) notices.push({ key: 'agenda', level: 'info', node: <AgendaBanner events={ongoing} now={agendaNow} /> });
  if (inbox.slack.length > 0 || inbox.mail.length > 0) {
    notices.push({ key: 'inbox', level: 'info', node: <InboxBanner pending={inbox} slack={data?.slack} mail={data?.mail} /> });
  }

  const togglePause = async () => {
    if (!runner) return;
    try {
      await api.post('/api/runner/pause', { paused: !runner.paused });
      notify(runner.paused ? t('app.runner.resumed') : t('app.runner.paused'));
      await load();
    } catch (err) {
      notify((err as Error).message, true);
    }
  };

  return (
    <div className="app">
      <header className="header">
        <div className="header-start">
          <MainMenu view={view} onSelect={setView} />
          {/* The logo goes home (the board), as logos do; it does not open the menu (D71).
              It is the only way to the board: the "Quadro" tab was removed (D81). */}
          <button
            className="brand"
            onClick={() => setView('board')}
            title={t('app.brand.title')}
            aria-current={view === 'board' ? 'page' : undefined}
          >
            {/* Same drawing as the favicon in index.html, so the header and the browser tab match: three orange
                columns, like a Trello board (restored by card #214 after the card #201 figure). */}
            <svg className="brand-mark" viewBox="0 0 32 32" aria-hidden="true">
              <rect x="2" y="4" width="8" height="24" rx="2" fill="#d97757" />
              <rect x="12" y="4" width="8" height="16" rx="2" fill="#d97757" opacity=".7" />
              <rect x="22" y="4" width="8" height="10" rx="2" fill="#d97757" opacity=".45" />
            </svg>
            <span className="brand-name">{PRODUCT_NAME}</span>
          </button>
        </div>
        {/* Pending tab only with something pending, text and count together (card #170).
            With no "Quadro" tab (D81) the nav exists only when this tab does. */}
        {showPendingTab(pendingCount) && (
          <nav className="tabs" aria-label={t('app.tabs.aria')}>
            <button
              className={'tab' + (view === 'today' ? ' active' : '')}
              onClick={() => setView('today')}
              aria-label={`${pendingTabLabel()}: ${pendingBadge}`}
              title={pendingViewName()}
            >
              {pendingTabLabel()}
              <span className="tab-badge" aria-hidden="true">
                {pendingBadge}
              </span>
            </button>
          </nav>
        )}
        {runner && (
          <>
            <div className="counters">
              {/* Unread cards of the whole board, not of the filtered view (card #350); only with one or more. */}
              {data && <UnseenChip cards={data.cards} apps={data.apps} open={unseenOpen} setOpen={setUnseenOpen} onOpen={setOpenId} />}
              {/* Runs and the 5-hour session in one pill: the automatic mode paces the first by the second (D83).
                  Only while something runs (card #209). */}
              {showRunnerPill(runner) && (
                <span className="counter runner-usage">
                  {(runner.antigravity?.shown || runner.codex?.shown || runner.openrouter?.shown || runner.ollama?.shown) && runner.concurrency ? (
                    // Each agent against its own limit (D99), its mark before its count (card #198 review):
                    // "[Claude] 1 de 3 (auto) · [Antigravity] 2 de 2". The mark carries the name; no spinner and no
                    // "rodando" before the count (card #208).
                    <>
                      <span className="runner-part" title={concurrencyTitle(runner.concurrency)}>
                        <AgentMark agent="claude" /> <strong>{runner.claudeRunning ?? 0}</strong>
                        <ConcurrencySelect concurrency={runner.concurrency} onChanged={() => void load()} notify={notify} />
                      </span>
                      {runner.antigravity?.shown && (
                        <span className="runner-part runner-part-agent" title={antigravityTitle(runner.antigravity)}>
                          <AgentMark agent="antigravity" /> <strong>{runner.antigravity.running}</strong>
                          <AntigravityConcurrencySelect lane={runner.antigravity} onChanged={() => void load()} notify={notify} />
                          {runner.antigravity.quota && <span className="runner-quota">{t('settings.conc.quotaShort')}</span>}
                        </span>
                      )}
                      {runner.codex?.shown && (
                        <span className="runner-part runner-part-agent" title={t('settings.conc.titleCodex')}>
                          <AgentMark agent="codex" /> <strong>{runner.codex.running}</strong>
                          <CodexConcurrencySelect lane={runner.codex} onChanged={() => void load()} notify={notify} />
                        </span>
                      )}
                      {(['openrouter', 'ollama'] as const).map((g) => {
                        const lane = runner[g];
                        if (!lane?.shown) return null;
                        return (
                          <span key={g} className="runner-part runner-part-agent" title={t(g === 'openrouter' ? 'settings.conc.titleOpenrouter' : 'settings.conc.titleOllama')}>
                            <AgentMark agent={g} /> <strong>{lane.running}</strong>
                            <GatewayConcurrencySelect agent={g} lane={lane} onChanged={() => void load()} notify={notify} />
                          </span>
                        );
                      })}
                    </>
                  ) : (
                    <span className="runner-part" title={concurrencyTitle(runner.concurrency)}>
                      <AgentMark agent="claude" /> <strong>{runner.running}</strong>
                      {runner.concurrency && <ConcurrencySelect concurrency={runner.concurrency} onChanged={() => void load()} notify={notify} />}
                    </span>
                  )}
                  <span className="counter-sep" aria-hidden="true" />
                  <UsageChip usage={data?.usage ?? null} codexUsage={data?.codexUsage ?? null} agents={runner} />
                </span>
              )}
              <AgendaChip agenda={data?.agenda ?? null} />
              <AutomationChip tick={automationsTick} onOpen={() => setView('automations')} />
              {'Notification' in window && Notification.permission === 'default' && (
                <button className="btn small" onClick={() => void Notification.requestPermission().then(() => load())}>
                  {t('app.notification.enable')}
                </button>
              )}
            </div>
            {/* The five icons stay in view like the menu, the logo and the pending tab: only the strip above scrolls (comment on card #186). */}
            <div className="header-actions">
              <ActionButton
                className={'btn small icon-btn' + (runner.paused ? ' primary' : '')}
                busyLabel=""
                onAction={togglePause}
                aria-label={runner.paused ? t('app.runner.resume') : t('app.runner.pause')}
                title={runner.paused ? t('app.runner.pausedTitle') : t('app.runner.runningTitle')}
              >
                {runner.paused ? <PlayIcon /> : <PauseIcon />}
              </ActionButton>
              <button
                className="btn small icon-btn"
                onClick={toggleSound}
                aria-pressed={sound}
                aria-label={sound ? t('app.sound.on') : t('app.sound.off')}
                title={
                  sound
                    ? t('app.sound.onTitle', {
                        waitingUser: statusLabel('waiting_user'),
                        waitingThird: statusLabel('waiting_third_party'),
                        review: statusLabel('review'),
                      })
                    : t('app.sound.offTitle', { review: statusLabel('review') })
                }
              >
                {sound ? <SoundOnIcon /> : <SoundOffIcon />}
              </button>
              <button
                className="btn small icon-btn"
                onClick={() => setTheme(NEXT_THEME[theme])}
                aria-label={t('app.theme.aria', { current: themeLabel(theme), next: themeLabel(NEXT_THEME[theme]).toLowerCase() })}
                title={t('app.theme.title', { current: themeLabel(theme), next: themeLabel(NEXT_THEME[theme]).toLowerCase() })}
              >
                {theme === 'light' ? <SunIcon /> : theme === 'dark' ? <MoonIcon /> : <MonitorIcon />}
              </button>
              <LanguageMenu />
              <HelpButton open={helpOpen} setOpen={setHelpOpen} />
            </div>
          </>
        )}
      </header>

      {view === 'board' && data && (
        <>
          <FilterBar
            filters={filters}
            setFilters={setFilters}
            apps={data.apps}
            labels={data.labels}
            repositories={data.repositories}
            searchRef={searchRef}
            sortView="board"
            sort={boardSort}
            setSort={setBoardSort}
          />
          <Board
            cards={filtered}
            totals={totals}
            sort={boardSort}
            apps={data.apps}
            labels={data.labels}
            repositories={data.repositories}
            focusId={focusId}
            onFocus={setFocusId}
            onOpen={setOpenId}
            onMove={(id, status, position) => {
              const card = data.cards.find((c) => c.id === id);
              return card ? move(card, status, position) : Promise.resolve();
            }}
            quickAddStatus={quickAdd}
            setQuickAddStatus={setQuickAdd}
            onQuickAdd={async (status, title) => {
              try {
                const appId = filters.appId ? Number(filters.appId) : null;
                await api.post('/api/cards', { title, status, appId, owner: 'user' });
                await load();
                return true;
              } catch (err) {
                notify((err as Error).message, true);
                return false;
              }
            }}
          />
        </>
      )}

      {view === 'today' && data && (
        <>
          <FilterBar
            filters={filters}
            setFilters={setFilters}
            apps={data.apps}
            labels={data.labels}
            repositories={data.repositories}
            searchRef={searchRef}
            sortView="today"
            sort={todaySort}
            setSort={setTodaySort}
          />
          <TodayView
            cards={filtered}
            total={hasActiveFilter(filters) ? todayItems(data.cards).length : undefined}
            apps={data.apps}
            sort={todaySort}
            onOpen={setOpenId}
          />
        </>
      )}

      {view === 'archived' && data && (
        <div className="page">
          <div className="page-inner">
            <h2 style={{ margin: '8px 0 12px' }}>{t('app.archived.title')}</h2>
            {archived.length === 0 ? (
              <p className="muted">{t('app.archived.empty')}</p>
            ) : (
              <div className="list">
                {archived.map((c) => (
                  <div key={c.id} className="list-row" role="button" tabIndex={0} {...cardClickHandlers(c.id, setOpenId)}>
                    <span className="pill">{statusLabel(c.status)}</span>
                    <div className="grow">
                      <span className="muted small">#{c.id}</span> {c.title}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {view === 'flow' && data && <FlowView apps={data.apps} reload={data} onOpen={setOpenId} />}

      {view === 'automations' && data && <AutomationsView tick={automationsTick} onOpen={setOpenId} notify={notify} />}

      {view === 'import' && data && (
        <ImportView triage={data.cards.filter((c) => c.status === 'triage')} onOpen={setOpenId} notify={notify} />
      )}

      {view === 'settings' && data && (
        <SettingsView
          apps={data.apps}
          labels={data.labels}
          repositories={data.repositories}
          notify={notify}
          liveConcurrency={runner?.concurrency ? concurrencyValue(runner.concurrency) : undefined}
          liveAntigravityConcurrency={runner?.antigravity ? antigravityConcurrencyValue(runner.antigravity) : undefined}
          limited={runner?.limited ?? []}
        />
      )}

      {/* Board-wide warnings live in a strip at the foot of the window, outside the scrolling area (card #173). */}
      <BannerDock notices={notices} />

      {openId !== null && data && (
        <CardModal
          key={openId}
          cardId={openId}
          apps={data.apps}
          labels={data.labels}
          repositories={data.repositories}
          onClose={() => setOpenId(null)}
          onOpenCard={setOpenId}
          notify={notify}
          move={(card, status) => move(card, status)}
          settleMs={advancedTo === openId ? MODAL_SETTLE_MS : 0}
          onLeftColumn={(card) => {
            const next = nextInColumn(filtered, card.id, card.status, boardSort);
            setAdvancedTo(next);
            setOpenId(next);
          }}
        />
      )}

      {toast && (
        <div
          className={'toast' + (toast.error ? ' error' : '') + (toast.card ? ' with-card' : '')}
          role="status"
          onMouseEnter={toast.card ? holdToast : undefined}
          onMouseLeave={toast.card ? releaseToast : undefined}
        >
          {toast.msg}
          {toast.card && (
            <a
              className="toast-card"
              href={cardHref(toast.card.id)}
              onClick={(e) => {
                // Ctrl/Cmd/Shift/middle click keep the browser's own behavior (new tab or window).
                if (opensElsewhere(e)) return;
                e.preventDefault();
                setOpenId(toast.card!.id);
                window.clearTimeout(toastTimer.current);
                setToast(null);
              }}
            >
              {toast.card.label}
            </a>
          )}
        </div>
      )}
    </div>
  );
}
