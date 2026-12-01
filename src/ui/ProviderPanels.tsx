import { useEffect, useMemo, useState } from 'react';
import { ActionButton } from './ActionButton';
import { api } from './api';
import { locale, t } from './i18n';
import type { Config } from './settings-fields';

/**
 * The OpenRouter and Ollama pages of "Agentes" (D143): the account or server status and the models
 * to pick from. Picking a model writes the draft; the save bar of the page saves it like any field.
 */

interface OpenRouterStatus {
  connected: boolean;
  source: 'oauth' | 'manual' | 'env' | null;
  connectedAt: string | null;
  hint: string | null;
}

interface ProviderModel {
  id: string;
  label: string;
  size?: number | null;
  parameterSize?: string | null;
}

interface OllamaStatus {
  url: string;
  reachable: boolean;
  version: string | null;
  models: ProviderModel[];
  error: string | null;
}

type Notify = (msg: string, error?: boolean) => void;

/** The login tab tells this screen it ended (the callback page posts here). */
const CHANNEL = 'dexm-providers';

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' }) : '');

/** Whether the page was reached on an address OpenRouter sends the login back to (localhost or https). */
export function loginReturnsHere(loc: Pick<Location, 'protocol' | 'hostname'>): boolean {
  return loc.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]', '::1'].includes(loc.hostname);
}

export function OpenRouterPanel({ draft, setDraft, notify }: { draft: Config; setDraft: (d: Config) => void; notify: Notify }) {
  const [status, setStatus] = useState<OpenRouterStatus | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [pasted, setPasted] = useState('');
  const [models, setModels] = useState<ProviderModel[] | null>(null);
  const [filter, setFilter] = useState('');

  const refresh = () => api.get<OpenRouterStatus>('/api/providers/openrouter').then(setStatus, (err) => notify(err.message, true));

  useEffect(() => {
    void refresh();
    let channel: BroadcastChannel | null = null;
    try {
      channel = new BroadcastChannel(CHANNEL);
      channel.onmessage = (e) => {
        if (e.data?.provider !== 'openrouter') return;
        setWaiting(false);
        void refresh();
        if (e.data.ok) notify(t('settings.or.connectedOk'));
      };
    } catch {
      /* no BroadcastChannel: the focus check below still catches the return */
    }
    const onFocus = () => void refresh();
    window.addEventListener('focus', onFocus);
    return () => {
      channel?.close();
      window.removeEventListener('focus', onFocus);
    };
  }, []);

  const loadModels = () =>
    api.get<{ models: ProviderModel[] }>('/api/providers/openrouter/models').then(
      (r) => setModels(r.models),
      (err) => notify(err.message, true),
    );

  useEffect(() => {
    if (status?.connected && models === null) void loadModels();
  }, [status?.connected]);

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return (models ?? []).filter((m) => !q || m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q)).slice(0, 200);
  }, [models, filter]);

  const login = async () => {
    // Opened before the request so the browser does not take it for a pop-up.
    const tab = window.open('about:blank', '_blank');
    try {
      const r = await api.post<{ url: string }>('/api/providers/openrouter/login');
      if (tab) tab.location.href = r.url;
      else window.location.href = r.url;
      setWaiting(true);
    } catch (err) {
      tab?.close();
      notify((err as Error).message, true);
    }
  };

  const via =
    status?.source === 'oauth'
      ? t('settings.or.viaOauth', { date: when(status.connectedAt) })
      : status?.source === 'manual'
        ? t('settings.or.viaManual', { date: when(status.connectedAt) })
        : status?.source === 'env'
          ? t('settings.or.viaEnv')
          : '';

  return (
    <div className="panel">
      <h3>{t('settings.or.accountTitle')}</h3>
      <p className="small muted">{t('settings.or.intro')}</p>
      {!status ? (
        <div className="muted">{t('settings.view.loading')}</div>
      ) : status.connected ? (
        <div className="provider-status">
          <span className="pill ok">{t('settings.or.connected')}</span>
          <span className="small">
            {via}
            {status.hint && ` · ${t('settings.or.keyHint', { hint: status.hint })}`}
          </span>
          {status.source !== 'env' && (
            <ActionButton
              className="btn small"
              onAction={() =>
                window.confirm(t('settings.or.disconnectConfirm')) &&
                api.del<OpenRouterStatus>('/api/providers/openrouter').then(
                  (s) => {
                    setStatus(s);
                    setModels(null);
                    notify(t('settings.or.disconnected'));
                  },
                  (err) => notify(err.message, true),
                )
              }
            >
              {t('settings.or.disconnect')}
            </ActionButton>
          )}
        </div>
      ) : (
        <>
          <div className="provider-status">
            <span className="pill warn">{t('settings.or.notConnected')}</span>
            <ActionButton className="btn primary small" onAction={login}>
              {t('settings.or.login')}
            </ActionButton>
          </div>
          {waiting && <p className="small">{t('settings.or.loginWaiting')}</p>}
          {!loginReturnsHere(window.location) && <p className="small muted">{t('settings.or.loginRemote')}</p>}
          <div className="field" style={{ marginTop: 12 }}>
            <label htmlFor="or-key">{t('settings.or.pasteLabel')}</label>
            <div className="provider-row">
              <input id="or-key" className="input" type="password" autoComplete="off" value={pasted} onChange={(e) => setPasted(e.target.value)} />
              <ActionButton
                className="btn small"
                disabled={!pasted.trim()}
                onAction={() =>
                  api.put<OpenRouterStatus>('/api/providers/openrouter/key', { key: pasted.trim() }).then(
                    (s) => {
                      setStatus(s);
                      setPasted('');
                      notify(t('settings.or.connectedOk'));
                    },
                    (err) => notify(err.message, true),
                  )
                }
              >
                {t('settings.or.pasteSave')}
              </ActionButton>
            </div>
          </div>
        </>
      )}
      <p className="small muted">{t('settings.or.keyStored')}</p>

      {status?.connected && (
        <>
          <h3 style={{ marginTop: 16 }}>{t('settings.or.models')}</h3>
          <div className="provider-row">
            <input className="input" placeholder={t('settings.or.filter')} aria-label={t('settings.or.filter')} value={filter} onChange={(e) => setFilter(e.target.value)} />
            <ActionButton className="btn small" onAction={loadModels}>
              {t('settings.or.modelsLoad')}
            </ActionButton>
          </div>
          {models && models.length === 0 && <p className="small">{t('settings.or.modelsNone')}</p>}
          <ModelList models={shown} current={String(draft.openrouterModel ?? '')} onPick={(id) => setDraft({ ...draft, openrouterModel: id })} />
        </>
      )}
    </div>
  );
}

export function OllamaPanel({ draft, setDraft, notify }: { draft: Config; setDraft: (d: Config) => void; notify: Notify }) {
  const [status, setStatus] = useState<OllamaStatus | null>(null);
  const check = () => api.get<OllamaStatus>('/api/providers/ollama').then(setStatus, (err) => notify(err.message, true));
  useEffect(() => {
    void check();
  }, []);
  const pull = 'ollama pull qwen3.5';
  return (
    <div className="panel">
      <h3>{t('settings.ol.status')}</h3>
      <p className="small muted">{t('settings.ol.intro')}</p>
      {!status ? (
        <div className="muted">{t('settings.view.loading')}</div>
      ) : (
        <div className="provider-status">
          <span className={'pill ' + (status.reachable ? 'ok' : 'warn')}>{status.reachable ? t('settings.ol.pillOn') : t('settings.ol.pillOff')}</span>
          <span className="small">
            {status.reachable
              ? t('settings.ol.reachable', { url: status.url, version: status.version ?? '?' })
              : t('settings.ol.unreachable', { url: status.url, error: status.error ?? '' })}
          </span>
          <ActionButton className="btn small" onAction={check}>
            {t('settings.ol.check')}
          </ActionButton>
        </div>
      )}
      {status && !status.reachable && (
        <>
          <p className="small">{t('settings.ol.install')}</p>
          <div className="code-line">
            <code>{pull}</code>
          </div>
        </>
      )}
      {status?.reachable && (
        <>
          <h3 style={{ marginTop: 16 }}>{t('settings.ol.models')}</h3>
          {status.models.length === 0 ? (
            <>
              <p className="small">{t('settings.ol.modelsNone')}</p>
              <div className="code-line">
                <code>{pull}</code>
              </div>
            </>
          ) : (
            <ModelList models={status.models} current={String(draft.ollamaModel ?? '')} onPick={(id) => setDraft({ ...draft, ollamaModel: id })} />
          )}
        </>
      )}
    </div>
  );
}

function ModelList({ models, current, onPick }: { models: ProviderModel[]; current: string; onPick: (id: string) => void }) {
  if (!models.length) return null;
  return (
    <ul className="provider-models">
      {models.map((m) => (
        <li key={m.id}>
          <span className="provider-model-name">
            <code>{m.id}</code>
            {m.label !== m.id && <span className="muted small"> {m.label}</span>}
            {m.parameterSize && <span className="muted small"> · {m.parameterSize}</span>}
          </span>
          {m.id === current ? (
            <span className="pill ok">{t('settings.or.inUse')}</span>
          ) : (
            <button type="button" className="btn small" onClick={() => onPick(m.id)} title={t('settings.or.pickedNote')}>
              {t('settings.or.use')}
            </button>
          )}
        </li>
      ))}
    </ul>
  );
}
