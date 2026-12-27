import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { AGENTS, AGENT_LABELS, EFFORT_LABELS, EFFORT_LEVELS, PERMISSION_MODES, REOPEN_ON_COMMENT, RESUME_MODES, STATUSES, UNSEEN_STATUSES, agentLabel, effortLabel, isAgentId, isResumeMode, modelFitsAgent, modelLabel, modelOptionsFor, resumeCommand, type AgentId, type App, type Card, type Label, type LinkKind, type Repository, type ResumeMode } from '../shared/domain';
import { jiraKeyList } from '../shared/jira';
import { resolvePluginRules } from '../shared/plugins';
import { ActionButton, ActionGroup, useBusy } from './ActionButton';
import { ApiError, api, fmtDate, useServerEvents, type CardDetailResponse } from './api';
import { latestDelivery } from './delivery';
import { statusLabel, statusShortLabel, t } from './i18n';
import { linkTarget, renderMarkdown, setCardLinks, setLinkContext } from './markdown';
import { useImagePaste } from './paste-image';
import { Timeline } from './Timeline';
import { CardLink } from './CardLink';
import { MergeQueueBox } from './MergeQueueBox';
import { BranchBox } from './BranchStatusView';
import { opensElsewhere } from './card-url';

/** What `GET /api/cards/:id/project` says about the card's `.dexm/project.yml` (card #121). */
interface ProjectInfo {
  file: string | null;
  error: string | null;
  scripts: Partial<Record<'setup' | 'check' | 'preview' | 'ship' | 'teardown', boolean>>;
  previewSlots: number | null;
  preview: { slot: number; running: boolean; startedAt: string } | null;
  previewBusy: boolean;
}

const resumeLabel = (m: ResumeMode) => t(m === 'resume' ? 'card.resumeResume' : m === 'auto' ? 'card.resumeAuto' : 'card.resumeHandoff');

/** Settings the modal names in the "padrão" option of its selects. */
interface ConfigDefaults {
  defaultModel?: string;
  defaultEffort?: string;
  defaultAgent?: string;
  resumeMode?: string;
  antigravityModel?: string;
  antigravityEffort?: string;
  codexModel?: string;
  codexEffort?: string;
  openrouterModel?: string;
  ollamaModel?: string;
  jiraBaseUrl?: string;
  jiraProjectKeys?: string;
  runPlugins?: string;
}

interface Props {
  cardId: number;
  apps: App[];
  labels: Label[];
  repositories?: Repository[];
  onClose: () => void;
  /** Opens another card in the modal (a task of this card, or the card it came from). */
  onOpenCard: (id: number) => void;
  notify: (msg: string, error?: boolean) => void;
  /** Moves the card; the owner stays as it is (D86). */
  move: (card: Card, status: Card['status']) => Promise<void>;
  /** Called after an approval or an archive, with the card as it was in its column: the parent opens the next one or closes. */
  onLeftColumn: (card: Card) => void;
  /**
   * Set when this card opened in place of one just approved or archived (D40): for this long its
   * action buttons stay locked, so a second click on "Aprovar" that lands as the answer arrives does
   * not approve the next card, whose button sits in the same spot (card #165).
   */
  settleMs?: number;
}

const linkKinds = (): { value: LinkKind; label: string }[] => [
  { value: 'pr', label: 'PR' },
  { value: 'jira', label: 'Jira' },
  { value: 'file', label: t('card.linkFile') },
  { value: 'url', label: 'URL' },
];

/**
 * Anchor attributes of a link of the Links field (card #449): a path opens through the server and a
 * card opens here, both through onTextLink, like the links of the texts (card #309).
 */
function linkAnchor(kind: LinkKind, value: string): Record<string, string> | null {
  const target = linkTarget(kind, value);
  if (!target) return null;
  if (target.cardId) return { href: '#', 'data-card-id': String(target.cardId) };
  if (target.path) return { href: '#', 'data-local-path': target.path, title: target.path };
  return { href: target.href!, target: '_blank', rel: 'noreferrer' };
}

export function CardModal({ cardId, apps, labels, repositories = [], onClose, onOpenCard, notify, move, onLeftColumn, settleMs = 0 }: Props) {
  const [settled, setSettled] = useState(settleMs <= 0);
  useEffect(() => {
    if (settleMs <= 0) return;
    const timer = window.setTimeout(() => setSettled(true), settleMs);
    return () => window.clearTimeout(timer);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const [detail, setDetail] = useState<CardDetailResponse | null>(null);
  const [project, setProject] = useState<ProjectInfo | null>(null);
  const [editingDesc, setEditingDesc] = useState(false);
  // Labels are created and recoloured right here, without the settings screen (card #53).
  const [labelForm, setLabelForm] = useState(false);
  const [newLabel, setNewLabel] = useState({ name: '', color: '#64748b' });
  const [desc, setDesc] = useState('');
  const [title, setTitle] = useState('');
  const [comment, setComment] = useState('');
  const [reply, setReply] = useState('');
  const [adjust, setAdjust] = useState('');
  const [showAdjust, setShowAdjust] = useState(false);
  const [newItem, setNewItem] = useState('');
  // The side panel (Lista, Dono, Projeto, Labels...) opens unfolded on every modal (card #349, reverting #166's default);
  // d or "Detalhes ›" folds it.
  const [sideOpen, setSideOpen] = useState(true);
  const [link, setLink] = useState({ kind: 'url' as LinkKind, value: '', title: '' });
  const [live, setLive] = useState<string[]>([]);
  const activityRef = useRef<HTMLDivElement>(null);
  // Actions with a keyboard path too (Ctrl+Enter, "a"): one in flight per key (card #165).
  const { track, isBusy } = useBusy();
  // Ctrl+V or drop of an image into any text field of the card (D57).
  const pasteError = (msg: string) => notify(msg, true);
  const descPaste = useImagePaste(setDesc, pasteError);
  const commentPaste = useImagePaste(setComment, pasteError);
  const replyPaste = useImagePaste(setReply, pasteError);
  const adjustPaste = useImagePaste(setAdjust, pasteError);
  // Default model and effort from the settings, named in the "padrão" option of the card's selects.
  const [defaults, setDefaults] = useState<ConfigDefaults>({});

  useEffect(() => {
    void api
      .get<ConfigDefaults>('/api/config')
      .then((d) => {
        // Before the state change, so the render it triggers already links the Jira keys (card #309).
        setLinkContext({ jiraBaseUrl: d.jiraBaseUrl, jiraProjectKeys: jiraKeyList(d.jiraProjectKeys) });
        setDefaults(d);
      })
      .catch(() => undefined);
  }, []);

  /**
   * Clicks on the links the card texts gained in card #309: a local path asks the server to open
   * it (the browser will not open file:// from this page), and #N opens that card here.
   */
  const onTextLink = (e: ReactMouseEvent) => {
    const a = (e.target as HTMLElement).closest?.('a[data-local-path], a[data-card-id]') as HTMLAnchorElement | null;
    if (!a) return;
    // A #N with Ctrl/Cmd/Shift follows its `?card=N` address to another tab or window (card #576).
    if (a.dataset.cardId && opensElsewhere(e)) return;
    e.preventDefault();
    if (a.dataset.cardId) {
      const id = Number(a.dataset.cardId);
      if (id && id !== cardId) onOpenCard(id);
      return;
    }
    const target = a.dataset.localPath ?? '';
    api
      .post('/api/open-path', { path: target, cardId })
      .then(() => notify(t('card.openingPath', { path: target })))
      .catch((err) => notify(err instanceof ApiError ? err.message : String(err), true));
  };

  // A ref, not a dependency of load: the Board hands a new array on every refresh (card #449).
  const repositoriesRef = useRef(repositories);
  repositoriesRef.current = repositories;

  const load = useCallback(async () => {
    try {
      const d = await api.get<CardDetailResponse>(`/api/cards/${cardId}`);
      // Before the state change: a #N that matches one of the card's PR links opens the PR (card #309).
      setCardLinks(
        d.card.links.map((l) => l.value),
        (d.card.repositoryIds ?? []).map((id) => repositoriesRef.current.find((r) => r.id === id)?.name ?? '').filter(Boolean),
      );
      setDetail(d);
      // The "Testar" button only shows when the card's repository has a preview in .dexm/project.yml.
      if (d.card.status === 'review' && d.card.worktreePath) {
        api.get<ProjectInfo>(`/api/cards/${cardId}/project`).then(setProject, () => setProject(null));
      } else {
        setProject(null);
      }
      setTitle(d.card.title);
      if (!editingDesc) setDesc(d.card.descriptionMd);
    } catch (err) {
      notify((err as Error).message, true);
      onClose();
    }
  }, [cardId, editingDesc, notify, onClose]);

  useEffect(() => {
    void load();
  }, [cardId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Opening a card in "Em revisão" or "Aguardando você" clears its "not seen yet" mark, also when it
  // arrives there while open (D84, D95). The server writes nothing when there is no mark to clear.
  const status = detail?.card.id === cardId ? detail.card.status : undefined;
  useEffect(() => {
    if (status && UNSEEN_STATUSES.includes(status)) void api.quietPost(`/api/cards/${cardId}/seen`).catch(() => undefined);
  }, [cardId, status]);

  useServerEvents((msg) => {
    // A task moving changes the list of a split card; the card it came from changes a task's header.
    const related = msg.cardId !== undefined && (msg.cardId === detail?.parent?.id || !!detail?.subtasks.some((task) => task.id === msg.cardId));
    if (related && msg.type === 'card.changed') {
      void load();
      return;
    }
    if (msg.cardId !== cardId) return;
    if (msg.type === 'execution.progress' && msg.data?.line) {
      setLive((prev) => [...prev.slice(-60), String(msg.data!.line)]);
      return;
    }
    if (msg.type === 'execution.started') setLive([]);
    void load();
  });

  /** Runs a write, then reloads the card. Resolves to false on error, so a draft is only cleared on success. */
  const run = async (fn: () => Promise<unknown>, ok?: string): Promise<boolean> => {
    try {
      await fn();
      if (ok) notify(ok);
      await load();
      return true;
    } catch (err) {
      notify(err instanceof ApiError ? err.message : String(err), true);
      return false;
    }
  };

  // A field edit shows at once (a controlled select would otherwise snap back to the old value until
  // the reload) and the header says "salvando…" until the server answers; an error reloads the truth.
  const [saving, setSaving] = useState(0);
  const patch = async (body: Record<string, unknown>) => {
    setDetail((d) => (d ? { ...d, card: { ...d.card, ...body } } : d));
    setSaving((n) => n + 1);
    try {
      if (!(await run(() => api.patch(`/api/cards/${cardId}`, body)))) await load();
    } finally {
      setSaving((n) => n - 1);
    }
  };

  // Approving or archiving takes the card out of its column. No reload here: the modal moves on to
  // the next card of that column, or closes.
  const leaveColumn = async (fn: () => Promise<unknown>, ok: string) => {
    if (!detail) return;
    const card = detail.card;
    try {
      await fn();
      notify(ok);
      onLeftColumn(card);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : String(err), true);
    }
  };
  // A project with the merge queue on keeps the approved card in review until the merge: the answer says so (card #122).
  const approve = () =>
    track('approve', async () => {
      if (!detail) return;
      const card = detail.card;
      try {
        const approved = await api.post<Card>(`/api/cards/${cardId}/approve`);
        if (approved?.mergeQueue) {
          notify(t('card.mergeQueued', { position: approved.mergeQueue.position }));
          await load();
        } else {
          notify(t('card.approved'));
          onLeftColumn(card);
        }
      } catch (err) {
        notify(err instanceof ApiError ? err.message : String(err), true);
      }
    });
  const archive = () => leaveColumn(() => api.post(`/api/cards/${cardId}/archive`, { archived: true }), t('card.archived'));

  // Sending a comment or a reply, by Ctrl+Enter or by the button, lets go of the focus (card #176, D82):
  // the field or button keeps no caret or ring, and the modal's shortcuts (e, a, d) work again.
  const releaseFocus = () => (document.activeElement as HTMLElement | null)?.blur();
  const sendReply = (text: string) => {
    releaseFocus();
    return track('reply', () => run(() => api.post(`/api/cards/${cardId}/reply`, { text }), t('card.replySent')).then((ok) => ok && setReply('')));
  };
  const sendComment = () => {
    releaseFocus();
    return track('comment', () => run(() => api.post(`/api/cards/${cardId}/comments`, { body: comment })).then((ok) => ok && setComment('')));
  };
  const sendAdjust = () =>
    track('adjust', () =>
      run(() => api.post(`/api/cards/${cardId}/adjust`, { text: adjust }), t('card.adjustSent')).then((ok) => {
        if (!ok) return;
        setAdjust('');
        setShowAdjust(false);
      }),
    );
  const addChecklistItem = () =>
    track('checklist-add', () => run(() => api.post(`/api/cards/${cardId}/checklist`, { text: newItem })).then((ok) => ok && setNewItem('')));
  const addLink = () =>
    track('link-add', () => run(() => api.post(`/api/cards/${cardId}/links`, link)).then((ok) => ok && setLink({ kind: link.kind, value: '', title: '' })));

  // Keyboard: e edits the description, a approves a card in review, d folds or unfolds the side panel.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (target.closest('input, textarea, select')) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === 'd') {
        e.preventDefault();
        setSideOpen((open) => !open);
      }
      if (e.key === 'e') {
        e.preventDefault();
        setEditingDesc(true);
      }
      if (e.key === 'a' && detail?.card.status === 'review' && !detail.card.mergeQueue && settled) {
        e.preventDefault();
        void approve();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // OpenRouter and Ollama have no fixed model list (D143): the card offers what the key or the server has.
  const gatewayModels = useGatewayModels((detail?.card.agent ?? (isAgentId(defaults.defaultAgent) ? defaults.defaultAgent : 'claude')) as AgentId);

  if (!detail) {
    return (
      <div className="modal-backdrop" onClick={onClose}>
        <div className="modal">{t('card.loading')}</div>
      </div>
    );
  }

  const { card, checklist, comments, executions, events, openQuestion, parent, subtasks } = detail;
  const tasksDone = subtasks.filter((task) => task.status === 'done').length;
  const running = executions.some((x) => x.status === 'running');
  const done = checklist.filter((i) => i.done).length;
  const workDir = card.worktreePath ?? executions.at(-1)?.cwd ?? null;
  const lastExec = executions.at(-1);
  const defaultAgent: AgentId = isAgentId(defaults.defaultAgent) ? defaults.defaultAgent : 'claude';
  // The agent of the next run, and the one that holds the session "Continuar no terminal" resumes.
  const agent: AgentId = card.agent ?? defaultAgent;
  const lastAgent: string = lastExec ? (lastExec.agent ?? 'claude') : agent;
  const modelOptions = [...modelOptionsFor(agent), ...gatewayModels.filter((m) => !modelOptionsFor(agent).some((o) => o.id === m.id))];
  // What the settings and the project already say, shown while the card has no rules of its own (D124).
  const inheritedPlugins = [...resolvePluginRules([defaults.runPlugins, apps.find((a) => a.id === card.appId)?.plugins])]
    .map(([name, on]) => (on ? '+' : '-') + name)
    .join(' ');
  const failed = card.status === 'waiting_user' && !openQuestion && lastExec && lastExec.status !== 'success' && lastExec.status !== 'waiting_user';
  const delivery = card.status === 'review' ? latestDelivery(comments) : null;
  // In review the description is closed by default, like "Pedido original" (card #96). Editing opens it.
  const collapseDesc = card.status === 'review' && !editingDesc;
  const descView = card.descriptionMd ? (
    <div className="md" onDoubleClick={() => setEditingDesc(true)} dangerouslySetInnerHTML={{ __html: renderMarkdown(card.descriptionMd) }} />
  ) : (
    <div className="md empty" onClick={() => setEditingDesc(true)}>
      {t('card.noDescriptionClick')}
    </div>
  );

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      notify(t('card.copied', { text }));
    } catch {
      notify(text);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={card.title} onClick={onTextLink}>
        <button className="btn link modal-close" onClick={onClose} aria-label={t('card.close')}>
          ✕
        </button>
        <div className={'modal-grid' + (sideOpen ? '' : ' side-folded')}>
          <div>
            <div className="muted small">
              #{card.id} · {t('card.in')} <strong>{statusLabel(card.status)}</strong>
              {card.archived ? ` · ${t('card.archivedSuffix')}` : ''}
              {parent && (
                <>
                  {` · ${t('card.taskOf')} `}
                  <CardLink className="btn link small" cardId={parent.id} onOpen={onOpenCard}>
                    #{parent.id} {parent.title}
                  </CardLink>
                </>
              )}
              {/* Only for edits without a button of their own: a busy button already says what it is doing. */}
              {(saving > 0 || ['labels', 'repositories', 'move'].some(isBusy) || checklist.some((i) => isBusy(`check-${i.id}`))) && (
                <>
                  {' · '}
                  <span className="saving-badge" role="status">
                    <span className="spinner" /> {t('card.saving')}
                  </span>
                </>
              )}
            </div>
            <input
              className="title-input"
              value={title}
              aria-label={t('card.title')}
              onChange={(e) => setTitle(e.target.value)}
              onBlur={() => title.trim() !== card.title && void patch({ title })}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                if (e.key === 'Escape') {
                  setTitle(card.title);
                  (e.target as HTMLInputElement).blur();
                }
              }}
            />

            {collapseDesc && (
              <details className="original-box">
                <summary>
                  {t('card.description')} <span className="kbd">e</span>
                </summary>
                {descView}
              </details>
            )}

            {card.originalTitle !== null &&
              (card.originalTitle !== card.title || (card.originalDescriptionMd ?? '') !== card.descriptionMd) && (
                <details className="original-box">
                  <summary>{t('card.originalRequest')}</summary>
                  <div className="original-title">{card.originalTitle}</div>
                  {card.originalDescriptionMd?.trim() ? (
                    <div className="md" dangerouslySetInnerHTML={{ __html: renderMarkdown(card.originalDescriptionMd) }} />
                  ) : (
                    <div className="muted small">{t('card.noDescription')}</div>
                  )}
                </details>
              )}

            {card.status === 'triage' && card.suggestionEvidence && (
              <div className="question-box">
                <strong>{t('card.importSuggestion')}</strong> {card.suggestedStatus ? statusLabel(card.suggestedStatus) : '—'}
                {card.suggestionConfidence != null ? ` ${t('card.confidence', { pct: Math.round(card.suggestionConfidence * 100) })}` : ''}
                <div className="md" dangerouslySetInnerHTML={{ __html: renderMarkdown(card.suggestionEvidence) }} />
              </div>
            )}

            {openQuestion && card.status === 'waiting_user' && (
              <div className="question-box">
                <strong>{t('card.claudeAsked')}</strong>
                <div className="md" dangerouslySetInnerHTML={{ __html: renderMarkdown(openQuestion.bodyMd) }} />
                {openQuestion.options && (
                  <ActionGroup locked={!settled || isBusy('reply')}>
                    <div className="actions">
                      {openQuestion.options.map((o) => (
                        <ActionButton key={o} className="btn" onAction={() => sendReply(o)}>
                          {o}
                        </ActionButton>
                      ))}
                    </div>
                  </ActionGroup>
                )}
                <textarea
                  className="input"
                  rows={3}
                  style={{ marginTop: 8 }}
                  placeholder={t('card.replyPlaceholder')}
                  value={reply}
                  onPaste={replyPaste.onPaste}
                  onDrop={replyPaste.onDrop}
                  onChange={(e) => setReply(e.target.value)}
                  onKeyDown={(e) => {
                    e.stopPropagation();
                    if (e.key === 'Enter' && e.ctrlKey && reply.trim()) void sendReply(reply);
                  }}
                />
                <div className="actions">
                  <ActionButton className="btn primary" disabled={!reply.trim()} busy={isBusy('reply')} busyLabel={t('card.sending')} onAction={() => sendReply(reply)}>
                    {t('card.reply')}
                  </ActionButton>
                </div>
              </div>
            )}

            {running && (
              <div className="live-box">
                <div className="section-title">
                  <span className="spinner" /> {t('card.working')}
                </div>
                <div className="live-line">{live.length ? live.join('\n') : t('card.waitingOutput')}</div>
              </div>
            )}

            {card.mergeQueue && (
              <MergeQueueBox info={card.mergeQueue} onCancel={() => run(() => api.post(`/api/cards/${cardId}/merge-cancel`), t('card.merge.cancelAsked'))} />
            )}

            {detail.branchStatus && (
              <BranchBox status={detail.branchStatus} onMerge={() => run(() => api.post(`/api/cards/${cardId}/merge`), t('card.branchMergeAsked'))} />
            )}

            <ActionGroup locked={!settled || isBusy('approve')}>
            <div className="actions">
              {['backlog', 'triage', 'waiting_third_party'].includes(card.status) && (
                <ActionButton
                  className="btn primary"
                  busyLabel={t('card.sendingToClaude')}
                  onAction={() => run(() => api.post(`/api/cards/${cardId}/send-to-claude`), t('card.queued'))}
                >
                  {t('card.sendToClaude')}
                </ActionButton>
              )}
              {card.status === 'triage' && (
                <>
                  <ActionButton className="btn" busyLabel={t('card.accepting')} onAction={() => run(() => api.post(`/api/triage/${cardId}/accept`, {}), t('card.accepted'))}>
                    {t('card.accept', { status: statusLabel(card.suggestedStatus && card.suggestedStatus !== 'triage' ? card.suggestedStatus : 'backlog') })}
                  </ActionButton>
                  <ActionButton className="btn" busyLabel={t('card.ignoring')} onAction={() => run(() => api.post(`/api/triage/${cardId}/ignore`, {}), t('card.ignored'))}>
                    {t('card.ignore')}
                  </ActionButton>
                </>
              )}
              {card.status === 'review' && !card.mergeQueue && (
                <>
                  <ActionButton className="btn ok" busy={isBusy('approve')} busyLabel={t('card.approving')} onAction={approve}>
                    {t('card.approve')} <span className="kbd">a</span>
                  </ActionButton>
                  <button className="btn" onClick={() => setShowAdjust(!showAdjust)}>
                    {t('card.askChanges')}
                  </button>
                  {project?.scripts.preview && (
                    <ActionButton
                      className="btn"
                      busyLabel={t('card.previewStarting')}
                      title={project.preview ? t('card.previewSlot', { slot: project.preview.slot }) : t('card.previewHint')}
                      onAction={() => run(() => api.post(`/api/cards/${cardId}/preview`), t('card.previewStarted'))}
                    >
                      {t('card.preview')}
                    </ActionButton>
                  )}
                </>
              )}
              {failed && (
                <ActionButton className="btn primary" busyLabel={t('card.requeueing')} onAction={() => run(() => api.post(`/api/cards/${cardId}/retry`), t('card.backInQueue'))}>
                  {t('card.retry')}
                </ActionButton>
              )}
              {running && (
                <ActionButton className="btn danger" busyLabel={t('card.stopping')} onAction={() => run(() => api.post(`/api/cards/${cardId}/stop`), t('card.stopped'))}>
                  {t('card.stop')}
                </ActionButton>
              )}
              {workDir && (
                <ActionButton className="btn" busyLabel={t('card.opening')} onAction={() => run(() => api.post(`/api/cards/${cardId}/open-vscode`), t('card.openingVscode'))}>
                  {t('card.openVscode')}
                </ActionButton>
              )}
              {card.claudeSessionId && (
                <button
                  className="btn"
                  onClick={() => void copy(`${workDir ? `cd "${workDir}"; ` : ''}${resumeCommand(lastAgent, card.claudeSessionId ?? '')}`)}
                >
                  {t('card.continueTerminal')}
                </button>
              )}
              <ActionButton
                className="btn"
                busyLabel={card.archived ? t('card.unarchiving') : t('card.archiving')}
                onAction={() => (card.archived ? run(() => api.post(`/api/cards/${cardId}/archive`, { archived: false }), t('card.unarchived')) : archive())}
              >
                {card.archived ? t('card.unarchive') : t('card.archive')}
              </ActionButton>
            </div>
            </ActionGroup>

            {showAdjust && card.status === 'review' && (
              <div className="section">
                <textarea
                  className="input"
                  rows={3}
                  autoFocus
                  placeholder={t('card.adjustPlaceholder')}
                  value={adjust}
                  onPaste={adjustPaste.onPaste}
                  onDrop={adjustPaste.onDrop}
                  onChange={(e) => setAdjust(e.target.value)}
                  onKeyDown={(e) => {
                    e.stopPropagation();
                    // Same shortcut as the reply and the comment boxes (card #174).
                    if (e.key === 'Enter' && e.ctrlKey && adjust.trim()) {
                      e.preventDefault();
                      void sendAdjust();
                    }
                  }}
                />
                <div className="actions">
                  <ActionButton className="btn primary" disabled={!adjust.trim()} busy={isBusy('adjust')} busyLabel={t('card.sending')} onAction={sendAdjust}>
                    {t('card.sendAdjust')}
                  </ActionButton>
                </div>
              </div>
            )}

            {delivery && (
              <div className="delivery-box">
                <div className="delivery-head">
                  <strong>{t('card.delivered')}</strong>
                  <span className="muted small">{fmtDate(delivery.summary.createdAt)}</span>
                  <button
                    className="btn link small"
                    onClick={() => activityRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
                  >
                    {t('card.seeActivity')}
                  </button>
                </div>
                <div className="md" dangerouslySetInnerHTML={{ __html: renderMarkdown(delivery.summary.bodyMd) }} />
                {delivery.after.map((c) => (
                  <div key={c.id} className="delivery-after">
                    <div className="muted small">{t('card.afterDelivery', { date: fmtDate(c.createdAt) })}</div>
                    <div className="md" dangerouslySetInnerHTML={{ __html: renderMarkdown(c.bodyMd) }} />
                  </div>
                ))}
              </div>
            )}

            {!collapseDesc && (
              <div className="section">
                <div className="section-title">
                  {t('card.description')} <span className="kbd">e</span>
                </div>
                {editingDesc ? (
                  <>
                    <textarea
                      className="input"
                      rows={10}
                      autoFocus
                      value={desc}
                      placeholder={t('card.descPlaceholder')}
                      onPaste={descPaste.onPaste}
                      onDrop={descPaste.onDrop}
                      onChange={(e) => setDesc(e.target.value)}
                      onKeyDown={(e) => {
                        e.stopPropagation();
                        if (e.key === 'Escape') {
                          setDesc(card.descriptionMd);
                          setEditingDesc(false);
                        }
                        if (e.key === 'Enter' && e.ctrlKey && !descPaste.uploading) {
                          setEditingDesc(false);
                          void patch({ descriptionMd: desc });
                        }
                      }}
                    />
                    <div className="actions">
                      {descPaste.uploading && <span className="muted small">{t('card.uploadingImage')}</span>}
                      <button
                        className="btn primary small"
                        disabled={descPaste.uploading}
                        onClick={() => {
                          setEditingDesc(false);
                          void patch({ descriptionMd: desc });
                        }}
                      >
                        {t('card.save')}
                      </button>
                      <button
                        className="btn small"
                        onClick={() => {
                          setDesc(card.descriptionMd);
                          setEditingDesc(false);
                        }}
                      >
                        {t('card.cancel')}
                      </button>
                    </div>
                  </>
                ) : (
                  descView
                )}
              </div>
            )}

            {subtasks.length > 0 && (
              <div className="section">
                <div className="section-title">
                  {t('card.tasks')}
                  <span className="muted small">{t('card.tasksDone', { done: tasksDone, total: subtasks.length })}</span>
                  <div className="progress">
                    <div style={{ width: `${(tasksDone / subtasks.length) * 100}%` }} />
                  </div>
                </div>
                <div className="muted small">{t('card.tasksHint')}</div>
                {subtasks.map((task) => (
                  <CardLink key={task.id} className="subtask-row" cardId={task.id} onOpen={onOpenCard}>
                    <span className="text">
                      <span className="muted small">#{task.id} </span>
                      {task.title}
                    </span>
                    <span className={`sub-status s-${task.status}`}>{statusShortLabel(task.status)}</span>
                  </CardLink>
                ))}
              </div>
            )}

            <div className="section">
              <div className="section-title">
                {t('card.checklist')}
                {checklist.length > 0 && (
                  <>
                    <span className="muted small">
                      {done}/{checklist.length}
                    </span>
                    <div className="progress">
                      <div style={{ width: `${(done / checklist.length) * 100}%` }} />
                    </div>
                  </>
                )}
              </div>
              {checklist.map((item) => (
                <div key={item.id} className={'checklist-item' + (item.done ? ' done' : '')}>
                  <input
                    type="checkbox"
                    checked={item.done}
                    aria-label={item.text}
                    disabled={isBusy(`check-${item.id}`)}
                    onChange={(e) => {
                      const doneNow = e.target.checked;
                      void track(`check-${item.id}`, () => run(() => api.patch(`/api/checklist/${item.id}`, { done: doneNow })));
                    }}
                  />
                  <span>{item.text}</span>
                  {item.createdBy === 'claude' && <span className="pill">{t('card.author.claude')}</span>}
                  <ActionButton className="btn link small" aria-label={t('card.removeItem')} onAction={() => run(() => api.del(`/api/checklist/${item.id}`))}>
                    ✕
                  </ActionButton>
                </div>
              ))}
              <input
                className="input"
                style={{ width: '100%', marginTop: 4 }}
                placeholder={isBusy('checklist-add') ? t('card.adding') : t('card.addItem')}
                aria-busy={isBusy('checklist-add') || undefined}
                value={newItem}
                onChange={(e) => setNewItem(e.target.value)}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === 'Enter' && newItem.trim()) void addChecklistItem();
                }}
              />
            </div>

            <div className="section" ref={activityRef}>
              <div className="section-title">{t('card.activity')}</div>
              <Timeline comments={comments} events={events} executions={executions} />
            </div>

            {/* Fixed at the bottom of the modal while it scrolls (card #96). */}
            <div className="section comment-dock">
              <div className="section-title">{t('card.comment')}</div>
              {REOPEN_ON_COMMENT.includes(card.status) && !card.archived && (
                <div className="muted small">{t('card.commentReopens', { status: statusLabel('ready') })}</div>
              )}
              {card.status === 'running' && <div className="muted small">{t('card.commentWhileRunning', { status: statusLabel('ready') })}</div>}
              <textarea
                className="input"
                rows={2}
                placeholder={t('card.commentPlaceholder')}
                value={comment}
                onPaste={commentPaste.onPaste}
                onDrop={commentPaste.onDrop}
                onChange={(e) => setComment(e.target.value)}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === 'Enter' && e.ctrlKey && comment.trim()) void sendComment();
                }}
              />
              <div className="actions">
                <ActionButton className="btn small" disabled={!comment.trim()} busy={isBusy('comment')} busyLabel={t('card.sending')} onAction={sendComment}>
                  {t('card.comment')}
                </ActionButton>
              </div>
            </div>
          </div>

          {!sideOpen ? (
            <button
              className="side-expand"
              onClick={() => setSideOpen(true)}
              title={t('card.showDetails')}
              aria-label={t('card.showDetailsAria')}
              aria-expanded={false}
              aria-controls="card-side"
            >
              <span className="side-expand-arrow" aria-hidden="true">
                ‹
              </span>
              <span className="side-expand-title">{t('card.details')}</span>
              <span className="kbd">d</span>
            </button>
          ) : (
            <aside className="sidebar" id="card-side">
              <button
                className="side-collapse"
                onClick={() => setSideOpen(false)}
                title={t('card.hideDetails')}
                aria-expanded={true}
                aria-controls="card-side"
              >
                {t('card.details')} <span className="side-expand-arrow" aria-hidden="true">›</span> <span className="kbd">d</span>
              </button>
              <div className="field">
                <label htmlFor="f-status">{t('card.list')}</label>
                <select
                  id="f-status"
                  className="input"
                  value={card.status}
                  disabled={running || isBusy('move')}
                  aria-busy={isBusy('move') || undefined}
                  onChange={(e) => {
                    const to = e.target.value as Card['status'];
                    void track('move', () => move(card, to).then(load));
                  }}
                >
                  {STATUSES.map((value) => (
                    <option key={value} value={value} disabled={value === 'running' || value === 'triage'}>
                      {statusLabel(value)}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="f-owner">{t('card.owner')}</label>
                <select id="f-owner" className="input" value={card.owner} onChange={(e) => void patch({ owner: e.target.value })}>
                  <option value="user">{t('card.ownerUser')}</option>
                  <option value="claude">{t('board.owner.claude')}</option>
                </select>
              </div>
              <div className="field">
                <label htmlFor="f-app">{t('card.project')}</label>
                <select
                  id="f-app"
                  className="input"
                  value={card.appId ?? ''}
                  onChange={(e) => void patch({ appId: e.target.value ? Number(e.target.value) : null })}
                >
                  <option value="">{t('card.noProject')}</option>
                  {apps
                    .filter((a) => !a.archived || a.id === card.appId)
                    .map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))}
                </select>
                {apps.length === 0 && <span className="muted small">{t('card.registerProjects')}</span>}
              </div>
              <div className="field">
                <label>{t('card.labels')}</label>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                  {labels.map((l) => {
                    const on = card.labelIds.includes(l.id);
                    return (
                      <button
                        key={l.id}
                        className="label-chip"
                        style={{ background: l.color, opacity: on ? 1 : 0.35, border: 0, cursor: 'pointer' }}
                        aria-pressed={on}
                        disabled={isBusy('labels')}
                        onClick={() =>
                          void track('labels', () =>
                            run(() =>
                              api.put(`/api/cards/${cardId}/labels`, {
                                labelIds: on ? card.labelIds.filter((x) => x !== l.id) : [...card.labelIds, l.id],
                              }),
                            ),
                          )
                        }
                      >
                        {l.name}
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    className="btn link small"
                    aria-expanded={labelForm}
                    aria-label={t('card.labels.addAria')}
                    title={t('card.labels.addAria')}
                    onClick={() => setLabelForm((v) => !v)}
                  >
                    {labelForm ? t('card.labels.done') : t('card.labels.add')}
                  </button>
                </div>
                {labelForm && (
                  <div className="label-form">
                    {labels.length > 0 && (
                      <div className="label-colors">
                        {labels.map((l) => (
                          <LabelColor key={l.id} label={l} onSave={(color) => run(() => api.patch(`/api/labels/${l.id}`, { color }))} />
                        ))}
                      </div>
                    )}
                    <form
                      className="label-new"
                      onSubmit={(e) => {
                        e.preventDefault();
                        const name = newLabel.name.trim();
                        if (!name) return;
                        void track('label-create', () =>
                          run(async () => {
                            const created = await api.post<Label>('/api/labels', { name, color: newLabel.color });
                            await api.put(`/api/cards/${cardId}/labels`, { labelIds: [...card.labelIds, created.id] });
                          }).then((ok) => ok && setNewLabel({ name: '', color: newLabel.color })),
                        );
                      }}
                    >
                      <input
                        type="color"
                        value={newLabel.color}
                        aria-label={t('card.labels.newColor')}
                        onChange={(e) => setNewLabel({ ...newLabel, color: e.target.value })}
                      />
                      <input
                        className="input"
                        placeholder={t('card.labels.new')}
                        value={newLabel.name}
                        onChange={(e) => setNewLabel({ ...newLabel, name: e.target.value })}
                      />
                      <button type="submit" className="btn small" disabled={!newLabel.name.trim() || isBusy('label-create')}>
                        {t('card.labels.create')}
                      </button>
                    </form>
                  </div>
                )}
              </div>
              <div className="field">
                <label id="f-repositories">{t('card.repositories')}</label>
                <div role="group" aria-labelledby="f-repositories" style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                  {repositories.map((x) => {
                    const ids = card.repositoryIds ?? [];
                    const on = ids.includes(x.id);
                    return (
                      <button
                        key={x.id}
                        className={'repo-chip toggle' + (on ? ' on' : '')}
                        aria-pressed={on}
                        disabled={isBusy('repositories')}
                        onClick={() =>
                          void track('repositories', () =>
                            run(() =>
                              api.put(`/api/cards/${cardId}/repositories`, {
                                repositoryIds: on ? ids.filter((y) => y !== x.id) : [...ids, x.id],
                              }),
                            ),
                          )
                        }
                      >
                        {x.name}
                      </button>
                    );
                  })}
                </div>
                {repositories.length === 0 && <span className="muted small">{t('card.registerRepositories')}</span>}
              </div>
              <div className="field">
                <label htmlFor="f-priority">{t('card.priority')}</label>
                <select id="f-priority" className="input" value={card.priority} onChange={(e) => void patch({ priority: Number(e.target.value) })}>
                  <option value={1}>{t('card.priority1')}</option>
                  <option value={2}>{t('card.priority2')}</option>
                  <option value={3}>{t('card.priority3')}</option>
                  <option value={4}>{t('card.priority4')}</option>
                </select>
              </div>
              <div className="field">
                <label htmlFor="f-due">{t('card.due')}</label>
                <input id="f-due" type="date" className="input" value={card.dueDate ?? ''} onChange={(e) => void patch({ dueDate: e.target.value || null })} />
              </div>
              <div className="field">
                <label htmlFor="f-repo">{t('card.repoPath')}</label>
                <input
                  id="f-repo"
                  className="input"
                  defaultValue={card.repoPath ?? ''}
                  placeholder={t('card.repoPathPlaceholder')}
                  onBlur={(e) => e.target.value !== (card.repoPath ?? '') && void patch({ repoPath: e.target.value.trim() || null })}
                  onKeyDown={(e) => e.stopPropagation()}
                />
              </div>
              <div className="field">
                <label htmlFor="f-base">{t('card.baseBranch')}</label>
                <input
                  id="f-base"
                  className="input"
                  defaultValue={card.baseBranch ?? ''}
                  placeholder={t('card.fromSettings')}
                  onBlur={(e) => e.target.value !== (card.baseBranch ?? '') && void patch({ baseBranch: e.target.value.trim() || null })}
                  onKeyDown={(e) => e.stopPropagation()}
                />
              </div>
              <div className="field">
                <label htmlFor="f-base-card">{t('card.baseCard')}</label>
                <input
                  id="f-base-card"
                  className="input"
                  type="number"
                  min={1}
                  step={1}
                  defaultValue={card.baseCardId ?? ''}
                  placeholder={t('card.baseCardPlaceholder')}
                  onBlur={(e) => {
                    const v = e.target.value.trim() === '' ? null : Number(e.target.value);
                    if (v !== card.baseCardId) void patch({ baseCardId: v });
                  }}
                  onKeyDown={(e) => e.stopPropagation()}
                />
                <div className="muted small">
                  {card.baseCard
                    ? t('card.dependsOnDetail', { id: card.baseCard.id, title: card.baseCard.title, status: statusLabel(card.baseCard.status) })
                    : t('card.baseCardHint')}
                </div>
              </div>
              {card.branch && (
                <div className="muted small">
                  {t('card.branch')} <code>{card.branch}</code>
                  <br />
                  Worktree: <code>{card.worktreePath}</code>
                </div>
              )}
              <div className="field">
                <label htmlFor="f-perm">{t('card.permissionMode')}</label>
                <select
                  id="f-perm"
                  className="input"
                  value={card.permissionMode ?? ''}
                  onChange={(e) => void patch({ permissionMode: e.target.value || null })}
                >
                  <option value="">{t('card.fromSettings')}</option>
                  {PERMISSION_MODES.filter((m) => m !== 'bypassPermissions').map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="f-agent">{t('card.agent')}</label>
                <select
                  id="f-agent"
                  className="input"
                  value={card.agent ?? ''}
                  onChange={(e) => {
                    const next = (e.target.value || null) as AgentId | null;
                    const nextAgent = next ?? defaultAgent;
                    // A model of the other agent's family would not be passed anyway (D92): clear it.
                    void patch(card.model && !modelFitsAgent(card.model, nextAgent) ? { agent: next, model: null } : { agent: next });
                  }}
                >
                  <option value="">{t('card.fromSettingsWith', { value: agentLabel(defaultAgent) })}</option>
                  {AGENTS.map((a) => (
                    <option key={a} value={a}>
                      {AGENT_LABELS[a]}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="f-resume" title={t('card.resumeModeHint')}>
                  {t('card.resumeMode')}
                </label>
                <select
                  id="f-resume"
                  className="input"
                  title={t('card.resumeModeHint')}
                  value={card.resumeMode ?? ''}
                  onChange={(e) => void patch({ resumeMode: (e.target.value || null) as ResumeMode | null })}
                >
                  <option value="">{t('card.fromSettingsWith', { value: resumeLabel(isResumeMode(defaults.resumeMode) ? defaults.resumeMode : 'auto') })}</option>
                  {RESUME_MODES.map((m) => (
                    <option key={m} value={m}>
                      {resumeLabel(m)}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="f-model">{t('card.model')}</label>
                <select id="f-model" className="input" value={card.model ?? ''} onChange={(e) => void patch({ model: e.target.value || null })}>
                  <option value="">
                    {t('card.fromSettingsWith', {
                      value:
                        agent === 'antigravity'
                          ? defaults.antigravityModel || AGENT_LABELS.antigravity
                          : agent === 'codex'
                            ? defaults.codexModel || AGENT_LABELS.codex
                            : agent === 'openrouter'
                              ? defaults.openrouterModel || AGENT_LABELS.openrouter
                              : agent === 'ollama'
                                ? defaults.ollamaModel || AGENT_LABELS.ollama
                                : modelLabel(defaults.defaultModel),
                    })}
                  </option>
                  {[...modelOptions, ...(card.model && !modelOptions.some((m) => m.id === card.model) ? [{ id: card.model, label: card.model }] : [])].map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="f-effort">{t('card.effort')}</label>
                <select
                  id="f-effort"
                  className="input"
                  value={card.effort ?? ''}
                  // Antigravity CLI takes the effort as the suffix of the model id (card #308).
                  title={agent === 'antigravity' ? t('card.effortAntigravity') : undefined}
                  onChange={(e) => void patch({ effort: e.target.value || null })}
                >
                  <option value="">
                    {t('card.fromSettingsWith', {
                      value:
                        agent === 'antigravity'
                          ? defaults.antigravityEffort
                            ? effortLabel(defaults.antigravityEffort)
                            : t('card.effortOfModel')
                          : agent === 'codex'
                            ? defaults.codexEffort
                              ? effortLabel(defaults.codexEffort)
                              : AGENT_LABELS.codex
                            : agent === 'openrouter' || agent === 'ollama'
                              ? // Only an effort the card asks for goes to OpenRouter or Ollama (D143).
                                AGENT_LABELS[agent]
                              : effortLabel(defaults.defaultEffort),
                    })}
                  </option>
                  {EFFORT_LEVELS.map((l) => (
                    <option key={l} value={l}>
                      {EFFORT_LABELS[l]}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="f-turns">{t('card.maxTurns')}</label>
                <input
                  id="f-turns"
                  type="number"
                  min={1}
                  className="input"
                  defaultValue={card.maxTurns ?? ''}
                  placeholder={t('card.noLimit')}
                  onBlur={(e) => void patch({ maxTurns: e.target.value ? Number(e.target.value) : null })}
                  onKeyDown={(e) => e.stopPropagation()}
                />
              </div>
              {/* Plugin rules of this card's runs (D128), over the project's and the settings'. Only Claude Code has plugins (not Antigravity nor Codex). */}
              <div className="field">
                <label htmlFor="f-plugins">{t('card.plugins')}</label>
                <input
                  id="f-plugins"
                  key={card.plugins ?? ''}
                  className="input"
                  defaultValue={card.plugins ?? ''}
                  // OpenRouter and Ollama runs are Claude Code too (D143): plugins apply.
                  disabled={agent !== 'claude' && agent !== 'openrouter' && agent !== 'ollama'}
                  title={t('card.pluginsHint')}
                  placeholder={inheritedPlugins ? t('card.pluginsInherited', { value: inheritedPlugins }) : t('card.pluginsNone')}
                  onBlur={(e) => e.target.value.trim() !== (card.plugins ?? '') && void patch({ plugins: e.target.value.trim() || null })}
                  onKeyDown={(e) => e.stopPropagation()}
                />
              </div>
              <label className="small" style={{ display: 'flex', gap: 6, alignItems: 'flex-start' }}>
                <input
                  type="checkbox"
                  checked={card.dangerousAllowed}
                  onChange={(e) => {
                    if (
                      e.target.checked &&
                      !window.confirm(t('card.dangerConfirm'))
                    ) {
                      return;
                    }
                    void patch({ dangerousAllowed: e.target.checked });
                  }}
                />
                <span>{t('card.danger')}</span>
              </label>

              <div className="field">
                <label>{t('card.links')}</label>
                {card.links.map((l, i) => {
                  const anchor = linkAnchor(l.kind, l.value);
                  return (
                    <div key={i} className="small" style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                      <span className="pill">{l.kind}</span>
                      {anchor ? (
                        <a style={{ overflowWrap: 'anywhere' }} {...anchor}>
                          {l.title || l.value}
                        </a>
                      ) : (
                        <span style={{ overflowWrap: 'anywhere' }}>{l.title || l.value}</span>
                      )}
                      <ActionButton className="btn link small" aria-label={t('card.removeLink')} onAction={() => run(() => api.del(`/api/cards/${cardId}/links/${i}`))}>
                        ✕
                      </ActionButton>
                    </div>
                  );
                })}
                <div className="link-add">
                  <select className="input" value={link.kind} onChange={(e) => setLink({ ...link, kind: e.target.value as LinkKind })} aria-label={t('card.linkKind')}>
                    {linkKinds().map((k) => (
                      <option key={k.value} value={k.value}>
                        {k.label}
                      </option>
                    ))}
                  </select>
                  <input
                    className="input"
                    placeholder={isBusy('link-add') ? t('card.adding') : t('card.linkPlaceholder')}
                  aria-busy={isBusy('link-add') || undefined}
                    value={link.value}
                    onChange={(e) => setLink({ ...link, value: e.target.value })}
                    onKeyDown={(e) => {
                      e.stopPropagation();
                      if (e.key === 'Enter' && link.value.trim()) void addLink();
                    }}
                  />
                </div>
              </div>
            </aside>
          )}
        </div>
      </div>
    </div>
  );
}

/** The models a gateway agent offers on the card (D143): the OpenRouter key's list, or what Ollama pulled. */
function useGatewayModels(agent: AgentId): { id: string; label: string }[] {
  const [models, setModels] = useState<{ id: string; label: string }[]>([]);
  useEffect(() => {
    setModels([]);
    // Claude Code: models the Anthropic API or docs list that the fixed list does not have yet (card #169).
    if (agent !== 'openrouter' && agent !== 'ollama' && agent !== 'claude') return;
    let live = true;
    const url = agent === 'openrouter' ? '/api/providers/openrouter/models' : agent === 'claude' ? '/api/providers/claude/models' : '/api/providers/ollama';
    api.get<{ models: { id: string; label: string }[] }>(url).then(
      (r) => live && setModels((r.models ?? []).map((m) => ({ id: m.id, label: m.label }))),
      // Not connected, or the server is down: the card keeps the fixed list and what it already has.
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [agent]);
  return models;
}

/**
 * A label of the card's quick form with its own color picker (card #53). The picker fires on every
 * drag, so the chip shows the color at once and the server gets it after a short pause.
 */
function LabelColor({ label, onSave }: { label: Label; onSave: (color: string) => Promise<unknown> }) {
  const [color, setColor] = useState(label.color);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => setColor(label.color), [label.color]);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  return (
    <label className="label-chip" style={{ background: color, gap: 4 }}>
      <input
        type="color"
        value={color}
        aria-label={t('card.labels.colorOf', { name: label.name })}
        onChange={(e) => {
          const next = e.target.value;
          setColor(next);
          if (timer.current) clearTimeout(timer.current);
          timer.current = setTimeout(() => void onSave(next), 400);
        }}
      />
      {label.name}
    </label>
  );
}
