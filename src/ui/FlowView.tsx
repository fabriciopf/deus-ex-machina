// "Acompanhamento" view (card #408): a timeline of the board, like a burndown. Created, done and open
// cards day by day, the numbers of the period against the one before, and where the work is stuck.
import { useEffect, useMemo, useState } from 'react';
import type { App } from '../shared/domain';
import { FLOW_GROUPS, computeFlow, daysToZero, type FlowAppFilter, type FlowHistory, type FlowResult } from '../shared/flow';
import { api } from './api';
import { DataTable, DayChart, Legend, dayLabel, type ChartSeries } from './FlowCharts';
import { locale, statusLabel, t } from './i18n';
import { cardClickHandlers } from './card-url';

/** Period choices, in days; null = since the first card. */
export const FLOW_PERIODS = [7, 14, 30, 90, null] as const;
export type FlowPeriod = (typeof FLOW_PERIODS)[number];

const STORE_KEY = 'cb:flow';
const AGING_SHOWN = 8;

interface Prefs {
  period: FlowPeriod;
  app: FlowAppFilter;
}

/** The saved period and project, or 14 days of every project. */
export function parseFlowPrefs(raw: string | null): Prefs {
  const fallback: Prefs = { period: 14, app: null };
  if (!raw) return fallback;
  try {
    const v = JSON.parse(raw) as Partial<Prefs>;
    const period = (FLOW_PERIODS as readonly unknown[]).includes(v.period) ? (v.period as FlowPeriod) : fallback.period;
    const app = v.app === 'none' || v.app === null || (typeof v.app === 'number' && Number.isInteger(v.app)) ? v.app : fallback.app;
    return { period, app };
  } catch {
    return fallback;
  }
}

function readPrefs(): Prefs {
  try {
    return parseFlowPrefs(window.localStorage.getItem(STORE_KEY));
  } catch {
    return parseFlowPrefs(null);
  }
}

/** A duration for people: minutes under an hour, hours under two days, days after that. */
export function fmtDuration(ms: number | null): string {
  if (ms === null) return t('flow.none');
  const fmt = (n: number, digits: number) => n.toLocaleString(locale(), { maximumFractionDigits: digits });
  const min = ms / 60_000;
  if (min < 60) return t('flow.dur.min', { n: fmt(Math.max(1, Math.round(min)), 0) });
  const h = min / 60;
  if (h < 48) return t('flow.dur.h', { n: fmt(h, h < 10 ? 1 : 0) });
  return t('flow.dur.d', { n: fmt(h / 24, 1) });
}

function fmtPct(x: number | null): string {
  return x === null ? t('flow.none') : `${Math.round(x * 100)}%`;
}

const GROUP_COLORS = { you: 'var(--flow-s3)', agent: 'var(--flow-s4)', third: 'var(--flow-s5)', backlog: 'var(--flow-s6)' } as const;

export function FlowView({ apps, reload, onOpen }: { apps: App[]; reload: unknown; onOpen: (id: number) => void }) {
  const [history, setHistory] = useState<FlowHistory | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [prefs, setPrefs] = useState<Prefs>(readPrefs);
  const [allAging, setAllAging] = useState(false);

  // Reads again when the board changes (the parent's data), at most once a second.
  useEffect(() => {
    let alive = true;
    const timer = window.setTimeout(
      () => {
        api
          .get<FlowHistory>('/api/flow')
          .then((h) => {
            if (!alive) return;
            setHistory(h);
            setError(null);
          })
          .catch((err: Error) => alive && setError(err.message));
      },
      history ? 1000 : 0,
    );
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reload]);

  useEffect(() => {
    try {
      window.localStorage.setItem(STORE_KEY, JSON.stringify(prefs));
    } catch {
      /* storage unavailable: the choice lasts only this tab */
    }
  }, [prefs]);

  const result = useMemo(() => (history ? computeFlow(history, { days: prefs.period, app: prefs.app }) : null), [history, prefs]);
  const appById = new Map(apps.map((a) => [a.id, a]));
  const appName = (id: number | null) => (id === null ? t('flow.app.none') : (appById.get(id)?.name ?? `#${id}`));

  return (
    <div className="page">
      <div className="page-inner flow-page">
        <div className="flow-head">
          <div>
            <h2 style={{ margin: '8px 0 2px' }}>{t('flow.title')}</h2>
            <div className="muted small">
              {t('flow.subtitle')}
              {result && result.days.length > 0 && (
                <> · {t('flow.range', { from: dayLabel(result.days[0].day), to: dayLabel(result.days[result.days.length - 1].day) })}</>
              )}
            </div>
          </div>
          <div className="flow-controls">
            <div className="flow-seg" role="group" aria-label={t('flow.period.label')}>
              {FLOW_PERIODS.map((p) => (
                <button
                  key={String(p)}
                  type="button"
                  className={prefs.period === p ? 'active' : ''}
                  aria-pressed={prefs.period === p}
                  onClick={() => setPrefs((x) => ({ ...x, period: p }))}
                >
                  {p === null ? t('flow.period.all') : t('flow.period.days', { n: p })}
                </button>
              ))}
            </div>
            <select
              className="input"
              aria-label={t('flow.app.label')}
              value={prefs.app === null ? '' : String(prefs.app)}
              onChange={(e) => {
                const v = e.target.value;
                setPrefs((x) => ({ ...x, app: v === '' ? null : v === 'none' ? 'none' : Number(v) }));
              }}
            >
              <option value="">{t('flow.app.all')}</option>
              {apps
                .filter((a) => !a.archived || a.id === prefs.app)
                .map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              <option value="none">{t('flow.app.none')}</option>
            </select>
          </div>
        </div>

        {error && <p className="flow-error">{t('flow.error', { error })}</p>}
        {!result && !error && <p className="muted">{t('flow.loading')}</p>}
        {result && <FlowBody result={result} period={prefs.period} appName={appName} showApps={prefs.app === null} allAging={allAging} setAllAging={setAllAging} onOpen={onOpen} />}
      </div>
    </div>
  );
}

function FlowBody({
  result,
  period,
  appName,
  showApps,
  allAging,
  setAllAging,
  onOpen,
}: {
  result: FlowResult;
  period: FlowPeriod;
  appName: (id: number | null) => string;
  showApps: boolean;
  allAging: boolean;
  setAllAging: (v: boolean) => void;
  onOpen: (id: number) => void;
}) {
  const { numbers: n, previous: p, days } = result;
  const dayKeys = days.map((d) => d.day);
  const nDays = days.length;
  const now = Date.parse(result.end);
  const inReview = result.aging.filter((a) => a.status === 'review').length;

  if (!n.created && !n.done && !n.openNow && !n.openStart) return <p className="muted">{t('flow.empty')}</p>;

  const burnup: ChartSeries[] = [
    { key: 'created', label: t('flow.series.created'), color: 'var(--flow-s1)', values: days.map((d) => d.cumCreated) },
    { key: 'done', label: t('flow.series.done'), color: 'var(--flow-s2)', values: days.map((d) => d.cumDone) },
  ];
  const daily: ChartSeries[] = [
    { key: 'created', label: t('flow.series.created'), color: 'var(--flow-s1)', values: days.map((d) => d.created) },
    { key: 'done', label: t('flow.series.done'), color: 'var(--flow-s2)', values: days.map((d) => d.done) },
  ];
  const open: ChartSeries[] = FLOW_GROUPS.map((g) => ({
    key: g,
    label: t(`flow.group.${g}`),
    hint: t(`flow.group.${g}Hint`),
    color: GROUP_COLORS[g],
    values: days.map((d) => d.open[g]),
  }));
  const zero = daysToZero(n, nDays);
  const prev = (value: string) => (p && period !== null ? t('flow.tile.prev', { value, days: period }) : undefined);

  const aging = allAging ? result.aging : result.aging.slice(0, AGING_SHOWN);

  return (
    <>
      <div className="flow-tiles">
        <Tile label={t('flow.tile.created')} value={n.created} sub={prev(String(p?.created ?? 0))} />
        <Tile label={t('flow.tile.done')} value={n.done} sub={prev(String(p?.done ?? 0))} extra={n.discarded ? t('flow.tile.doneSub', { n: n.discarded }) : undefined} />
        <Tile label={t('flow.tile.open')} value={n.openNow} sub={t('flow.tile.openSub', { n: n.openStart })} />
        <Tile label={t('flow.tile.lead')} value={fmtDuration(n.leadMedian)} sub={t('flow.tile.leadSub', { p85: fmtDuration(n.leadP85) })} extra={prev(fmtDuration(p?.leadMedian ?? null))} />
        <Tile label={t('flow.tile.review')} value={fmtDuration(n.reviewMedian)} sub={t('flow.tile.reviewSub', { n: inReview })} />
        <Tile label={t('flow.tile.firstPass')} value={fmtPct(n.firstPass)} sub={t('flow.tile.firstPassSub', { n: n.adjustments })} />
        <Tile label={t('flow.tile.runs')} value={n.runs} sub={t('flow.tile.runsSub', { n: n.questions })} />
      </div>

      <section className="flow-card">
        <h3>{t('flow.open.title')}</h3>
        <p className="muted small">{t('flow.open.note')}</p>
        <Legend series={open} />
        <DayChart kind="stacked" days={dayKeys} series={open} ariaLabel={t('flow.open.title')} />
        <p className="small flow-projection">
          {zero !== null
            ? t('flow.projection.zero', { days: nDays, done: n.done, created: n.created, n: zero })
            : t('flow.projection.grow', { created: n.created, done: n.done })}
        </p>
        <DataTable days={dayKeys} series={open} total />
      </section>

      <div className="flow-pair">
        <section className="flow-card">
          <h3>{t('flow.burnup.title')}</h3>
          <p className="muted small">{t('flow.burnup.note')}</p>
          <Legend series={burnup} />
          <DayChart kind="lines" days={dayKeys} series={burnup} ariaLabel={t('flow.burnup.title')} />
          <DataTable days={dayKeys} series={burnup} />
        </section>
        <section className="flow-card">
          <h3>{t('flow.daily.title')}</h3>
          <Legend series={daily} />
          <DayChart kind="columns" days={dayKeys} series={daily} ariaLabel={t('flow.daily.title')} />
          <DataTable days={dayKeys} series={daily} />
        </section>
      </div>

      <div className="flow-pair">
        <section className="flow-card">
          <h3>{t('flow.aging.title')}</h3>
          <p className="muted small">{t('flow.aging.note')}</p>
          {result.aging.length === 0 ? (
            <p className="muted">{t('flow.aging.empty')}</p>
          ) : (
            <div className="list flow-aging">
              {aging.map((a) => (
                <div key={a.id} className="list-row" role="button" tabIndex={0} {...cardClickHandlers(a.id, onOpen)} onKeyDown={(e) => e.key === 'Enter' && onOpen(a.id)}>
                  <div className="grow">
                    <div>
                      <span className="muted small">#{a.id}</span> {a.title}
                    </div>
                    <div className="muted small">
                      {t('flow.aging.since', { age: fmtDuration(now - Date.parse(a.since)), list: statusLabel(a.status) })} · {appName(a.appId)} ·{' '}
                      {t('flow.aging.created', { age: fmtDuration(now - Date.parse(a.createdAt)) })}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
          {result.aging.length > AGING_SHOWN && (
            <button type="button" className="btn flow-more" onClick={() => setAllAging(!allAging)}>
              {allAging ? t('flow.aging.less') : t('flow.aging.more', { n: result.aging.length })}
            </button>
          )}
        </section>
        {showApps && result.byApp.length > 0 && (
          <section className="flow-card">
            <h3>{t('flow.byApp.title')}</h3>
            <div className="flow-apps-scroll">
            <table className="flow-apps">
              <thead>
                <tr>
                  <th>{t('flow.byApp.project')}</th>
                  <th>{t('flow.byApp.created')}</th>
                  <th>{t('flow.byApp.done')}</th>
                  <th>{t('flow.byApp.open')}</th>
                  <th>{t('flow.byApp.lead')}</th>
                </tr>
              </thead>
              <tbody>
                {result.byApp.map((r) => (
                  <tr key={String(r.appId)}>
                    <td>{appName(r.appId)}</td>
                    <td>{r.created}</td>
                    <td>{r.done}</td>
                    <td>{r.openNow}</td>
                    <td>{fmtDuration(r.leadMedian)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          </section>
        )}
      </div>
    </>
  );
}

function Tile({ label, value, sub, extra }: { label: string; value: number | string; sub?: string; extra?: string }) {
  return (
    <div className="flow-tile">
      <div className="flow-tile-label">{label}</div>
      <div className="flow-tile-value">{typeof value === 'number' ? value.toLocaleString(locale()) : value}</div>
      {sub && <div className="muted small">{sub}</div>}
      {extra && <div className="muted small">{extra}</div>}
    </div>
  );
}

