import { useEffect, useState } from 'react';
import { PR_POLICIES, type App, type AppCandidate } from '../shared/domain';
import { ActionButton } from './ActionButton';
import { api } from './api';
import { t } from './i18n';

const DEFAULT_COLOR = '#64748b';

/** One registered app: name and folder are edited in place and saved on blur. */
function AppRow({ app, notify }: { app: App; notify: (msg: string, error?: boolean) => void }) {
  const [name, setName] = useState(app.name);
  const [folder, setFolder] = useState(app.path ?? '');
  const [plugins, setPlugins] = useState(app.plugins ?? '');
  const [protectedBranches, setProtectedBranches] = useState(app.protectedBranches ?? '');
  useEffect(() => setName(app.name), [app.name]);
  useEffect(() => setFolder(app.path ?? ''), [app.path]);
  useEffect(() => setPlugins(app.plugins ?? ''), [app.plugins]);
  useEffect(() => setProtectedBranches(app.protectedBranches ?? ''), [app.protectedBranches]);

  const save = (patch: Partial<Pick<App, 'name' | 'path' | 'color' | 'archived' | 'plugins' | 'autoMerge' | 'prPolicy' | 'protectedBranches'>>, undo?: () => void) =>
    api.patch(`/api/apps/${app.id}`, patch).catch((err) => {
      undo?.();
      notify(err.message, true);
    });

  return (
    <div className="app-row small">
      <input type="color" value={app.color} aria-label={t('settings.apps.colorOf', { name: app.name })} onChange={(e) => void save({ color: e.target.value })} />
      <input
        className="input app-name"
        value={name}
        aria-label={t('settings.apps.nameOf', { name: app.name })}
        style={{ textDecoration: app.archived ? 'line-through' : undefined }}
        onChange={(e) => setName(e.target.value)}
        onBlur={() => name.trim() !== app.name && void save({ name }, () => setName(app.name))}
      />
      <input
        className="input app-path"
        value={folder}
        placeholder={t('settings.apps.folderOptional')}
        aria-label={t('settings.apps.folderOf', { name: app.name })}
        title={folder}
        onChange={(e) => setFolder(e.target.value)}
        onBlur={() => folder.trim() !== (app.path ?? '') && void save({ path: folder.trim() || null }, () => setFolder(app.path ?? ''))}
      />
      {/* Plugin rules of this project's runs (D128), over the settings' runPlugins. */}
      <input
        className="input app-plugins"
        value={plugins}
        placeholder={t('settings.apps.plugins')}
        aria-label={t('settings.apps.pluginsOf', { name: app.name })}
        title={t('settings.h.runPlugins')}
        onChange={(e) => setPlugins(e.target.value)}
        onBlur={() => plugins.trim() !== (app.plugins ?? '') && void save({ plugins: plugins.trim() }, () => setPlugins(app.plugins ?? ''))}
      />
      <ActionButton className="btn small" busyLabel={app.archived ? t('settings.apps.reactivating') : t('settings.apps.archiving')} onAction={() => save({ archived: !app.archived })}>
        {app.archived ? t('settings.apps.reactivate') : t('settings.apps.archive')}
      </ActionButton>
      {/* What the project's cards do with git (card #122): the merge queue on approval, and the push policy and protected branches over the Settings' ones. */}
      <div className="app-git">
        <label className="app-merge" title={t('settings.apps.autoMergeHint')}>
          <input type="checkbox" checked={app.autoMerge} aria-label={t('settings.apps.autoMergeOf', { name: app.name })} onChange={(e) => void save({ autoMerge: e.target.checked })} />
          {t('settings.apps.autoMerge')}
        </label>
        <select
          className="input app-pr-policy"
          value={app.prPolicy ?? ''}
          aria-label={t('settings.apps.prPolicyOf', { name: app.name })}
          title={t('settings.apps.prPolicyHint')}
          onChange={(e) => void save({ prPolicy: (e.target.value || null) as App['prPolicy'] })}
        >
          <option value="">{t('settings.apps.prPolicyInherit')}</option>
          {PR_POLICIES.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
        <input
          className="input app-protected"
          value={protectedBranches}
          placeholder={t('settings.apps.protected')}
          aria-label={t('settings.apps.protectedOf', { name: app.name })}
          title={t('settings.apps.protectedHint')}
          onChange={(e) => setProtectedBranches(e.target.value)}
          onBlur={() => protectedBranches.trim() !== (app.protectedBranches ?? '') && void save({ protectedBranches: protectedBranches.trim() }, () => setProtectedBranches(app.protectedBranches ?? ''))}
        />
      </div>
    </div>
  );
}

/**
 * Apps a card can be about (e.g. "Conciliação bancária", "NFS-e", "Deus Ex Machina"). Usually a folder of
 * the workspace: the panel suggests the repositories and the monorepo apps it finds there.
 */
export function AppsPanel({ apps, notify }: { apps: App[]; notify: (msg: string, error?: boolean) => void }) {
  const [draft, setDraft] = useState({ name: '', path: '', color: DEFAULT_COLOR });
  const [candidates, setCandidates] = useState<AppCandidate[] | null>(null);
  // Suggestions already added leave the list at once, not when the reload comes back (card #165).
  const [added, setAdded] = useState<ReadonlySet<string>>(new Set());

  // Reload the suggestions whenever the registered list changes (a suggestion added leaves the list).
  const appsKey = apps.map((a) => `${a.id}:${a.path ?? ''}`).join('|');
  useEffect(() => {
    void api
      .get<AppCandidate[]>('/api/apps/discover')
      .then(setCandidates)
      .catch(() => setCandidates([]));
  }, [appsKey]);

  const create = (input: { name: string; path: string | null; color: string }, done?: () => void) =>
    api
      .post('/api/apps', input)
      .then(() => {
        notify(t('settings.apps.created', { name: input.name }));
        done?.();
      })
      .catch((err) => notify(err.message, true));
  const shown = candidates?.filter((c) => !added.has(c.path)) ?? null;

  return (
    <div className="panel">
      <h3>{t('settings.apps.title')}</h3>
      <p className="muted small">{t('settings.apps.intro')}</p>
      {apps.length > 0 ? (
        <div className="list">
          {apps.map((a) => (
            <AppRow key={a.id} app={a} notify={notify} />
          ))}
        </div>
      ) : (
        <p className="muted small">{t('settings.apps.none')}</p>
      )}
      <div className="actions">
        <input type="color" value={draft.color} aria-label={t('settings.apps.newColor')} onChange={(e) => setDraft({ ...draft, color: e.target.value })} />
        <input className="input" placeholder={t('settings.apps.new')} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
        <input className="input" placeholder={t('settings.apps.folderOptional')} value={draft.path} onChange={(e) => setDraft({ ...draft, path: e.target.value })} />
        <ActionButton
          className="btn"
          disabled={!draft.name.trim()}
          busyLabel={t('settings.view.creating')}
          onAction={() => create({ ...draft, path: draft.path.trim() || null }, () => setDraft({ name: '', path: '', color: DEFAULT_COLOR }))}
        >
          {t('settings.apps.create')}
        </ActionButton>
      </div>
      {shown && shown.length > 0 && (
        <>
          <h4 className="apps-suggest-title">{t('settings.apps.found')}</h4>
          <p className="muted small">{t('settings.apps.foundIntro')}</p>
          <div className="list">
            {shown.map((c) => (
              <div key={c.path} className="app-suggest small">
                <span className="pill">{c.kind === 'repo' ? t('settings.apps.kindRepo') : t('settings.apps.kindApp')}</span>
                <span className="app-name">{c.name}</span>
                <span className="muted app-path" title={c.path}>
                  {c.path}
                </span>
                <ActionButton
                  className="btn small"
                  busyLabel={t('settings.view.adding')}
                  onAction={() => create({ name: c.name, path: c.path, color: DEFAULT_COLOR }, () => setAdded((prev) => new Set(prev).add(c.path)))}
                >
                  {t('settings.apps.add')}
                </ActionButton>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
