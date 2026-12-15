import { useEffect, useMemo, useState, type KeyboardEvent } from 'react';
import {
  DndContext,
  DragOverlay,
  MouseSensor,
  TouchSensor,
  closestCorners,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
} from '@dnd-kit/core';
import { SortableContext, arrayMove, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { NEWEST_FIRST_STATUSES, isColumnShown, STATUSES, type App, type CardSummary, type Label, type Repository, type Status } from '../shared/domain';
import { ActionButton, useBusy } from './ActionButton';
import { CardTile } from './CardTile';
import { cardClickHandlers } from './card-url';
import { collapsedStripLabel, columnCountText, columnNeedsAttention } from './board-filters';
import { DEFAULT_SORT, compareCards, type CardSort } from './card-sort';
import { statusDescription, statusLabel, t } from './i18n';

/** Lists nobody drops a card into by hand: the runner and the importer own them. */
const NO_DROP: Status[] = ['running', 'triage'];

/**
 * Lists that fold into a narrow strip, each remembered per browser. Triagem folds toward the left
 * edge and Concluída toward the right one, where the strip stays pinned while the board scrolls.
 */
export const COLLAPSIBLE: Partial<Record<Status, { storeKey: string; side: 'left' | 'right' }>> = {
  triage: { storeKey: 'cb:triage-collapsed', side: 'left' },
  done: { storeKey: 'cb:done-collapsed', side: 'right' },
};

export function readCollapsed(): Set<Status> {
  const out = new Set<Status>();
  for (const [status, cfg] of Object.entries(COLLAPSIBLE)) {
    try {
      if (cfg && localStorage.getItem(cfg.storeKey) === '1') out.add(status as Status);
    } catch {
      /* storage unavailable */
    }
  }
  return out;
}

type Columns = Record<Status, number[]>;

/** Ids per column in the chosen order (card #152); the board order is the default. */
export function group(cards: CardSummary[], sort: CardSort = DEFAULT_SORT.board): Columns {
  const out = Object.fromEntries(STATUSES.map((s) => [s, [] as number[]])) as Columns;
  for (const c of [...cards].sort((a, b) => compareCards(a, b, sort))) out[c.status].push(c.id);
  return out;
}

const colId = (s: Status) => `col:${s}`;

/** Position between the neighbours at `index` of the final list (excluding the moved card). */
export function positionAt(ids: number[], index: number, byId: Map<number, CardSummary>, movingId: number): number {
  const others = ids.filter((id) => id !== movingId);
  const prev = index > 0 ? byId.get(others[index - 1])?.position : undefined;
  const next = index < others.length ? byId.get(others[index])?.position : undefined;
  if (prev === undefined && next === undefined) return 1024;
  if (prev === undefined) return next! - 1024;
  if (next === undefined) return prev + 1024;
  return (prev + next) / 2;
}

interface BoardProps {
  cards: CardSummary[];
  apps: App[];
  labels: Label[];
  repositories?: Repository[];
  focusId: number | null;
  onFocus: (id: number | null) => void;
  onOpen: (id: number) => void;
  onMove: (cardId: number, status: Status, position: number) => Promise<void>;
  /** Resolves to true once the card exists, so the draft is only cleared on success. */
  onQuickAdd: (status: Status, title: string) => Promise<boolean>;
  quickAddStatus: Status | null;
  setQuickAddStatus: (s: Status | null) => void;
  /** Cards per status before the search and filters; set only while one is active (card #108). */
  totals?: Record<string, number>;
  /** Order inside each column (card #152). Any order but the board's own one makes dragging only change the column. */
  sort?: CardSort;
}

function SortableCard(props: {
  card: CardSummary;
  apps: Map<number, App>;
  labels: Map<number, Label>;
  repositories: Map<number, Repository>;
  focused: boolean;
  saving: boolean;
  onOpen: (id: number) => void;
  onFocus: (id: number) => void;
}) {
  const { card } = props;
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: card.id,
    // A card whose move is still on its way stays put until the server answers (card #165).
    disabled: card.running || props.saving,
  });
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      props.onOpen(card.id);
    }
  };
  return (
    <CardTile
      ref={setNodeRef}
      card={card}
      apps={props.apps}
      labels={props.labels}
      repositories={props.repositories}
      focused={props.focused}
      dragging={isDragging}
      saving={props.saving}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      {...attributes}
      {...listeners}
      role="button"
      aria-label={`#${card.id} ${card.title}`}
      // Ctrl/Cmd-click and the middle button open the card in a new tab (card #576, D148).
      {...cardClickHandlers(card.id, props.onOpen)}
      onFocus={() => props.onFocus(card.id)}
      onKeyDown={onKeyDown}
    />
  );
}

function Column(props: {
  status: Status;
  ids: number[];
  byId: Map<number, CardSummary>;
  apps: Map<number, App>;
  labels: Map<number, Label>;
  repositories: Map<number, Repository>;
  focusId: number | null;
  savingId: number | null;
  collapsed: boolean;
  toggleCollapsed: () => void;
  isOver: boolean;
  onOpen: (id: number) => void;
  onFocus: (id: number) => void;
  quickAdd: boolean;
  setQuickAdd: (open: boolean) => void;
  onQuickAdd: (title: string) => Promise<boolean>;
  total?: number;
}) {
  const count = columnCountText(props.ids.length, props.total);
  const label = statusLabel(props.status);
  const attention = columnNeedsAttention(props.status, props.ids.length, props.total);
  const title = (
    <span className={'column-title' + (attention ? ' attention' : '')}>
      <span className="column-title-text">{label}</span>
    </span>
  );
  const countTitle = props.total === undefined ? undefined : t('board.column.countTitle', { shown: props.ids.length, total: props.total });
  const { setNodeRef } = useDroppable({ id: colId(props.status), disabled: NO_DROP.includes(props.status) });
  const [draft, setDraft] = useState('');
  const [showInfo, setShowInfo] = useState(false);
  // Enter and the button both add: one card per submit, however many times either is hit (card #165).
  // Every hook stays above the folded strip's early return: a hook below it made expanding a folded
  // column render one hook more than before, and React threw the whole board away (card #178).
  const { track, isBusy } = useBusy();
  const side = COLLAPSIBLE[props.status]?.side;
  if (props.collapsed) {
    return (
      <section className={'column collapsed' + (side === 'right' ? ' collapsed-right' : '')} aria-label={label}>
        <button
          className="column-expand"
          onClick={props.toggleCollapsed}
          title={t('board.column.expand', { status: label })}
          aria-label={collapsedStripLabel(label, props.ids.length, props.total)}
          aria-expanded={false}
        >
          <span className="column-expand-arrow" aria-hidden="true">
            {side === 'right' ? '‹' : '›'}
          </span>
          <span className="column-count" title={countTitle}>{count}</span>
          {title}
        </button>
      </section>
    );
  }
  const canQuickAdd = props.status === 'backlog' || props.status === 'ready' || props.status === 'waiting_third_party';
  const adding = isBusy('add');
  const submit = () =>
    track('add', async () => {
      const title = draft.trim();
      if (!title) return;
      if (await props.onQuickAdd(title)) setDraft('');
    });
  // A shown column with no card shrinks to its header: title and count, nothing to share the width for (card #227).
  // It widens again while the quick-add box or the description is open, which need the room.
  const empty = props.ids.length === 0 && !props.quickAdd && !showInfo;
  return (
    <section className={'column' + (empty ? ' empty' : '') + (props.isOver ? ' drop-target' : '')} aria-label={label}>
      <div className="column-head">
        {title}
        <button
          className="info-btn"
          title={statusDescription(props.status)}
          aria-label={t('board.column.info', { status: label })}
          aria-expanded={showInfo}
          onClick={() => setShowInfo(!showInfo)}
        >
          i
        </button>
        <span className="column-count" title={countTitle}>{count}</span>
        {side && (
          <button
            className="btn link small"
            onClick={props.toggleCollapsed}
            title={t('board.column.collapse', { status: label })}
            aria-label={t('board.column.collapse', { status: label })}
          >
            {side === 'right' ? '›' : '‹'}
          </button>
        )}
      </div>
      {showInfo && <p className="column-info">{statusDescription(props.status)}</p>}
      <div className="column-body" ref={setNodeRef}>
        <SortableContext items={props.ids} strategy={verticalListSortingStrategy}>
          {props.ids.map((id) => {
            const card = props.byId.get(id);
            return card ? (
              <SortableCard
                key={id}
                card={card}
                apps={props.apps}
                labels={props.labels}
                repositories={props.repositories}
                focused={props.focusId === id}
                saving={props.savingId === id}
                onOpen={props.onOpen}
                onFocus={props.onFocus}
              />
            ) : null;
          })}
        </SortableContext>
      </div>
      {canQuickAdd && (
        <div className="column-foot">
          {props.quickAdd ? (
            <div className="quick-add">
              <textarea
                className="input"
                autoFocus
                rows={2}
                placeholder={t('board.column.quickAddPlaceholder')}
                value={draft}
                readOnly={adding}
                aria-busy={adding || undefined}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void submit();
                  }
                  if (e.key === 'Escape') props.setQuickAdd(false);
                }}
              />
              <div className="actions" style={{ marginTop: 6 }}>
                <ActionButton className="btn primary small" busy={adding} busyLabel={t('board.column.adding')} onAction={submit}>
                  {t('board.column.add')}
                </ActionButton>
                <button className="btn small" disabled={adding} onClick={() => props.setQuickAdd(false)}>
                  {t('board.column.cancel')}
                </button>
              </div>
            </div>
          ) : (
            <button className="btn link" onClick={() => props.setQuickAdd(true)}>
              {t('board.column.addCard')}
            </button>
          )}
        </div>
      )}
    </section>
  );
}

export function Board(props: BoardProps) {
  const byId = useMemo(() => new Map(props.cards.map((c) => [c.id, c])), [props.cards]);
  const apps = useMemo(() => new Map(props.apps.map((a) => [a.id, a])), [props.apps]);
  const labels = useMemo(() => new Map(props.labels.map((l) => [l.id, l])), [props.labels]);
  const repositories = useMemo(() => new Map((props.repositories ?? []).map((x) => [x.id, x])), [props.repositories]);
  const sort = props.sort ?? DEFAULT_SORT.board;
  const manual = sort.key === 'manual';
  const [columns, setColumns] = useState<Columns>(() => group(props.cards, sort));
  const [activeId, setActiveId] = useState<number | null>(null);
  const [overCol, setOverCol] = useState<Status | null>(null);
  // The card whose move is on its way: it keeps the place it was dropped in and shows "salvando"
  // until the server answers, instead of jumping back while the request is out (card #165).
  const [savingId, setSavingId] = useState<number | null>(null);
  const [collapsed, setCollapsed] = useState<Set<Status>>(readCollapsed);
  // Mouse drags after 6px. A finger has to hold the card first (card #106): a plain swipe scrolls the
  // board sideways and the columns up and down instead of picking the card up.
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 8 } }),
  );

  useEffect(() => {
    if (activeId === null && savingId === null) setColumns(group(props.cards, sort));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.cards, activeId, savingId, sort.key, sort.dir]);

  const save = async (moving: number, status: Status, position: number) => {
    setSavingId(moving);
    try {
      await props.onMove(moving, status, position);
    } finally {
      setSavingId(null);
    }
  };

  const toggleCollapsed = (status: Status) => {
    const cfg = COLLAPSIBLE[status];
    if (!cfg) return;
    const next = new Set(collapsed);
    if (next.has(status)) next.delete(status);
    else next.add(status);
    setCollapsed(next);
    try {
      localStorage.setItem(cfg.storeKey, next.has(status) ? '1' : '0');
    } catch {
      /* storage unavailable */
    }
  };

  const containerOf = (id: string | number): Status | null => {
    if (typeof id === 'string' && id.startsWith('col:')) return id.slice(4) as Status;
    for (const s of STATUSES) if (columns[s].includes(Number(id))) return s;
    return null;
  };

  const onDragStart = (e: DragStartEvent) => setActiveId(Number(e.active.id));

  const onDragOver = ({ active, over }: DragOverEvent) => {
    if (!over) return setOverCol(null);
    const from = containerOf(active.id);
    const to = containerOf(over.id);
    setOverCol(to);
    if (!from || !to || from === to || NO_DROP.includes(to)) return;
    setColumns((prev) => {
      const moving = Number(active.id);
      const target = prev[to].filter((id) => id !== moving);
      const overIndex = target.indexOf(Number(over.id));
      // A newest-first list takes the arrival on top, whatever the drop point (D58).
      const index = NEWEST_FIRST_STATUSES.includes(to) ? 0 : overIndex >= 0 ? overIndex : target.length;
      target.splice(index, 0, moving);
      return { ...prev, [from]: prev[from].filter((id) => id !== moving), [to]: target };
    });
  };

  const onDragEnd = async ({ active, over }: DragEndEvent) => {
    const moving = Number(active.id);
    setOverCol(null);
    const card = byId.get(moving);
    const container = containerOf(active.id);
    if (!card || !container || !over) {
      setActiveId(null);
      return;
    }
    // With a sort other than the board order, the order inside a column is the sort's: a drop in the
    // same column changes nothing, and the card goes back where the sort puts it.
    if (!manual && container === card.status) {
      setColumns(group(props.cards, sort));
      setActiveId(null);
      return;
    }
    if (!manual) {
      // Into another column: the drop point means nothing in a sorted column, so the card takes the
      // place it would have in the board order (top of a newest-first list, else the end).
      const target = group(props.cards)[container].filter((id) => id !== moving);
      const index = NEWEST_FIRST_STATUSES.includes(container) ? 0 : target.length;
      // Until the answer, the card waits in the column it was dropped in, where the sort puts it.
      setColumns((prev) => {
        const next = { ...prev, [card.status]: prev[card.status].filter((id) => id !== moving) };
        const sorted = group([...props.cards.filter((c) => c.id !== moving), { ...card, status: container }], sort)[container];
        return { ...next, [container]: sorted };
      });
      setActiveId(null);
      await save(moving, container, positionAt([...target.slice(0, index), moving, ...target.slice(index)], index, byId, moving));
      return;
    }
    let ids = columns[container];
    const overIndex = ids.indexOf(Number(over.id));
    const fromIndex = ids.indexOf(moving);
    if (overIndex >= 0 && overIndex !== fromIndex) ids = arrayMove(ids, fromIndex, overIndex);
    setColumns((prev) => ({ ...prev, [container]: ids }));
    const index = ids.indexOf(moving);
    const unchanged = container === card.status && group(props.cards, sort)[container].indexOf(moving) === index;
    setActiveId(null);
    if (unchanged) return;
    await save(moving, container, positionAt(ids, index, byId, moving));
  };

  const active = activeId !== null ? byId.get(activeId) : undefined;

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCorners}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDragEnd={(e) => void onDragEnd(e)}
      onDragCancel={() => {
        setActiveId(null);
        setOverCol(null);
        setColumns(group(props.cards, sort));
      }}
    >
      <div className="board">
        {STATUSES.filter((status) =>
          isColumnShown(status, {
            count: columns[status].length,
            total: props.totals?.[status],
            dragging: activeId !== null,
            droppable: !NO_DROP.includes(status),
            quickAdd: props.quickAddStatus === status,
          }),
        ).map((status) => (
          <Column
            key={status}
            status={status}
            ids={columns[status]}
            byId={byId}
            apps={apps}
            labels={labels}
            repositories={repositories}
            focusId={props.focusId}
            savingId={savingId}
            collapsed={collapsed.has(status)}
            toggleCollapsed={() => toggleCollapsed(status)}
            isOver={activeId !== null && overCol === status && !NO_DROP.includes(status)}
            onOpen={props.onOpen}
            onFocus={(id) => props.onFocus(id)}
            quickAdd={props.quickAddStatus === status}
            setQuickAdd={(open) => props.setQuickAddStatus(open ? status : null)}
            onQuickAdd={(title) => props.onQuickAdd(status, title)}
            total={props.totals ? (props.totals[status] ?? 0) : undefined}
          />
        ))}
      </div>
      <DragOverlay>{active ? <CardTile card={active} apps={apps} labels={labels} repositories={repositories} overlay /> : null}</DragOverlay>
    </DndContext>
  );
}

/** Ids per visible column, in screen order, for arrow-key navigation. */
export function navigationGrid(cards: CardSummary[], collapsed: ReadonlySet<Status>, sort?: CardSort): number[][] {
  const cols = group(cards, sort);
  return STATUSES.filter((s) => !collapsed.has(s)).map((s) => cols[s]);
}
