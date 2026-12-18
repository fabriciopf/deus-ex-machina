// Small SVG charts of the "Acompanhamento" view (card #408): lines, stacked areas, paired columns and
// stacked columns (card #643) over days, with a crosshair tooltip, a legend and, optionally, a dashed
// reference line (a limit). No chart library: the Board ships none.
import { useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode, type RefObject } from 'react';
import { locale, t } from './i18n';

export interface ChartSeries {
  key: string;
  label: string;
  /** CSS color, usually a `var(--flow-s1)` token. */
  color: string;
  values: number[];
  /** Shown as the legend item's title. */
  hint?: string;
}

const M = { top: 14, right: 44, bottom: 26, left: 38 };
const HEIGHT = 220;

/** Clean upper bound and ticks for a count axis (0 / 5 / 10 …), four or five steps. */
export function niceTicks(max: number): number[] {
  if (max <= 0) return [0, 1];
  const rough = max / 4;
  const pow = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 5, 10].map((m) => m * pow).find((s) => s >= rough) ?? 10 * pow;
  const top = Math.ceil(max / step) * step;
  const ticks: number[] = [];
  for (let v = 0; v <= top + step / 2; v += step) ticks.push(Math.round(v));
  return ticks;
}

/** Day label for the axis and the tooltip, in the current language (dd/mm, or mm/dd in English). */
export function dayLabel(day: string, withWeekday = false): string {
  const d = new Date(day + 'T00:00:00');
  return d.toLocaleDateString(locale(), withWeekday ? { weekday: 'short', day: '2-digit', month: '2-digit' } : { day: '2-digit', month: '2-digit' });
}

/** Indexes of the days that get an axis label: at most ~7, always the last one. */
export function tickIndexes(n: number, max = 7): number[] {
  if (n <= 0) return [];
  const every = Math.max(1, Math.ceil(n / max));
  const out: number[] = [];
  for (let i = n - 1; i >= 0; i -= every) out.unshift(i);
  return out;
}

function useWidth(): [RefObject<HTMLDivElement | null>, number] {
  const ref = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(640);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => setWidth(Math.max(280, Math.floor(el.clientWidth)));
    read();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

/** A dashed horizontal line across the plot, such as a limit (card #643): its value and its name. */
export interface RefLine {
  value: number;
  label: string;
  /** Shown as the legend item's title. */
  hint?: string;
}

export function Legend({ series, refLine }: { series: ChartSeries[]; refLine?: RefLine | null }) {
  return (
    <div className="flow-legend">
      {series.map((s) => (
        <span key={s.key} className="flow-legend-item" title={s.hint}>
          <span className="flow-swatch" style={{ background: s.color }} />
          {s.label}
        </span>
      ))}
      {refLine && (
        <span className="flow-legend-item" title={refLine.hint}>
          <span className="flow-swatch-line" />
          {refLine.label}
        </span>
      )}
    </div>
  );
}

/** Numbers as the axes and the tooltip show them by default: whole, grouped in the UI language. */
const plain = (v: number) => v.toLocaleString(locale());

/** Left margin that fits the longest axis label: ~6.5 px a character at 11 px, plus the gap to the plot. */
export function leftMargin(labels: string[]): number {
  return Math.max(M.left, Math.ceil(Math.max(0, ...labels.map((l) => l.length)) * 6.5) + 10);
}

type Kind = 'lines' | 'stacked' | 'columns' | 'stackedColumns';

interface FrameProps {
  kind: Kind;
  days: string[];
  series: ChartSeries[];
  /** Stacked areas: the tooltip and the end label also show the sum. */
  totalLabel?: string;
  ariaLabel: string;
  /** How a value reads on the axis, in the tooltip and on the end label (default: whole, grouped). */
  format?: (v: number) => string;
  /** A dashed horizontal line, such as a limit; the axis grows to keep it in view. */
  refLine?: RefLine | null;
}

/** One chart: axes, marks by kind, the hover crosshair and its tooltip. */
export function DayChart({ kind, days, series, totalLabel, ariaLabel, format = plain, refLine }: FrameProps) {
  const [ref, width] = useWidth();
  const [hover, setHover] = useState<number | null>(null);
  const n = days.length;
  const stacked = kind === 'stacked' || kind === 'stackedColumns';
  const banded = kind === 'columns' || kind === 'stackedColumns';
  const stacks = stacked ? stackOf(series, n) : null;
  const max = Math.max(0, refLine?.value ?? 0, ...(stacks ? stacks[stacks.length - 1] ?? [] : series.flatMap((s) => s.values)));
  const ticks = niceTicks(max);
  const left = leftMargin(ticks.map(format));
  const innerW = width - left - M.right;
  const innerH = HEIGHT - M.top - M.bottom;
  const top = ticks[ticks.length - 1] || 1;
  const y = (v: number) => M.top + innerH - (v / top) * innerH;
  const band = innerW / Math.max(1, n);
  // Lines and areas put the days on points; columns in bands.
  const x = (i: number) => (banded ? left + band * (i + 0.5) : n === 1 ? left + innerW / 2 : left + (innerW * i) / (n - 1));

  const onMove = (e: PointerEvent<SVGRectElement>) => {
    const rect = (e.currentTarget.ownerSVGElement ?? e.currentTarget).getBoundingClientRect();
    const px = e.clientX - rect.left;
    const i = banded ? Math.floor((px - left) / band) : n === 1 ? 0 : Math.round(((px - left) / innerW) * (n - 1));
    setHover(Math.min(n - 1, Math.max(0, i)));
  };

  let marks: ReactNode = null;
  if (kind === 'lines') {
    marks = series.map((s) => {
      const d = s.values.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('');
      const last = s.values[n - 1] ?? 0;
      return (
        <g key={s.key}>
          <path d={d} fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
          <circle cx={x(n - 1)} cy={y(last)} r={4} fill={s.color} stroke="var(--surface)" strokeWidth={2} />
          <text x={x(n - 1) + 8} y={y(last) + 4} className="flow-end-label">
            {format(last)}
          </text>
        </g>
      );
    });
  } else if (kind === 'stacked' && stacks) {
    marks = series.map((s, k) => {
      const upper = stacks[k];
      const lower = k ? stacks[k - 1] : new Array<number>(n).fill(0);
      const pts = upper.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`);
      const back = lower.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).reverse();
      const d = n === 1 ? `M${left},${y(upper[0])}H${left + innerW}V${y(lower[0])}H${left}Z` : `M${pts.join('L')}L${back.join('L')}Z`;
      return <path key={s.key} d={d} fill={s.color} fillOpacity={0.85} stroke="var(--surface)" strokeWidth={1.5} strokeLinejoin="round" />;
    });
    const total = stacks[stacks.length - 1]?.[n - 1] ?? 0;
    marks = (
      <>
        {marks}
        <text x={x(n - 1) + 8} y={y(total) + 4} className="flow-end-label">
          {format(total)}
        </text>
      </>
    );
  } else if (kind === 'columns') {
    const per = series.length;
    const bar = Math.max(2, Math.min(24, (band * 0.7 - (per - 1) * 2) / per));
    const group = per * bar + (per - 1) * 2;
    marks = series.map((s, k) =>
      s.values.map((v, i) => {
        if (!v) return null;
        const left = x(i) - group / 2 + k * (bar + 2);
        const h = y(0) - y(v);
        const r = Math.min(4, bar / 2, h);
        const d = `M${left},${y(0)}V${y(v) + r}Q${left},${y(v)} ${left + r},${y(v)}H${left + bar - r}Q${left + bar},${y(v)} ${left + bar},${y(v) + r}V${y(0)}Z`;
        return <path key={`${s.key}-${i}`} d={d} fill={s.color} />;
      }),
    );
  } else if (kind === 'stackedColumns' && stacks) {
    // One column a day, the series stacked bottom to top with a 2 px surface gap between segments; only
    // the top of the column is rounded (dataviz: rounded data-end, square at the baseline).
    const bar = Math.max(2, Math.min(24, band * 0.7));
    const GAP = 2;
    marks = days.map((_, i) => {
      const topK = series.reduce((found, s, k) => ((s.values[i] ?? 0) > 0 ? k : found), -1);
      return series.map((s, k) => {
        const v = s.values[i] ?? 0;
        if (!v) return null;
        const below = k ? stacks[k - 1][i] : 0;
        const lo = y(below) - (below > 0 ? GAP / 2 : 0);
        const hi = y(stacks[k][i]) + (k < topK ? GAP / 2 : 0);
        if (lo - hi < 0.5) return null;
        const l = x(i) - bar / 2;
        const r = k === topK ? Math.min(4, bar / 2, lo - hi) : 0;
        const d = `M${l},${lo}V${hi + r}Q${l},${hi} ${l + r},${hi}H${l + bar - r}Q${l + bar},${hi} ${l + bar},${hi + r}V${lo}Z`;
        return <path key={`${s.key}-${i}`} d={d} fill={s.color} />;
      });
    });
  }

  const tip = hover === null ? null : tooltipRows(series, stacks, hover, totalLabel, format, refLine);
  const tipLeft = hover === null ? 0 : x(hover);
  return (
    <div className="flow-chart" ref={ref}>
      <svg width={width} height={HEIGHT} role="img" aria-label={ariaLabel} onPointerLeave={() => setHover(null)}>
        {ticks.map((v) => (
          <g key={v}>
            <line x1={left} x2={left + innerW} y1={y(v)} y2={y(v)} className="flow-grid" />
            <text x={left - 6} y={y(v) + 4} textAnchor="end" className="flow-axis">
              {format(v)}
            </text>
          </g>
        ))}
        {tickIndexes(n).map((i) => (
          <text key={i} x={x(i)} y={HEIGHT - 8} textAnchor="middle" className="flow-axis">
            {dayLabel(days[i])}
          </text>
        ))}
        {marks}
        {refLine && (
          <g>
            <line x1={left} x2={left + innerW} y1={y(refLine.value)} y2={y(refLine.value)} className="flow-ref-line" />
            <text x={left + innerW + 6} y={y(refLine.value) + 4} className="flow-ref-label">
              {format(refLine.value)}
            </text>
          </g>
        )}
        {hover !== null && <line x1={x(hover)} x2={x(hover)} y1={M.top} y2={M.top + innerH} className="flow-crosshair" />}
        {hover !== null &&
          kind === 'lines' &&
          series.map((s) => <circle key={s.key} cx={x(hover)} cy={y(s.values[hover] ?? 0)} r={4} fill={s.color} stroke="var(--surface)" strokeWidth={2} />)}
        <rect x={left} y={M.top} width={innerW} height={innerH} fill="transparent" onPointerMove={onMove} onPointerDown={onMove} />
      </svg>
      {tip && hover !== null && (
        <div
          className="flow-tooltip"
          role="status"
          style={tipLeft > width - 190 ? { right: width - tipLeft + 10, top: M.top } : { left: tipLeft + 10, top: M.top }}
        >
          <div className="flow-tooltip-day">{dayLabel(days[hover], true)}</div>
          {tip}
        </div>
      )}
    </div>
  );
}

/** Running sums of the series, bottom to top: stacks[k][i] is the top of series k on day i. */
function stackOf(series: ChartSeries[], n: number): number[][] {
  const out: number[][] = [];
  for (let k = 0; k < series.length; k++) {
    out.push(Array.from({ length: n }, (_, i) => (k ? out[k - 1][i] : 0) + (series[k].values[i] ?? 0)));
  }
  return out;
}

function tooltipRows(
  series: ChartSeries[],
  stacks: number[][] | null,
  i: number,
  totalLabel: string | undefined,
  format: (v: number) => string,
  refLine: RefLine | null | undefined,
): ReactNode {
  // A stack reads top to bottom in the tooltip, like the chart.
  const ordered = stacks ? [...series].reverse() : series;
  return (
    <>
      {ordered.map((s) => (
        <div key={s.key} className="flow-tooltip-row">
          <span className="flow-swatch" style={{ background: s.color }} />
          <span className="grow">{s.label}</span>
          <b>{format(s.values[i] ?? 0)}</b>
        </div>
      ))}
      {stacks && (
        <div className="flow-tooltip-row flow-tooltip-total">
          <span className="grow">{totalLabel ?? t('flow.total')}</span>
          <b>{format(stacks[stacks.length - 1]?.[i] ?? 0)}</b>
        </div>
      )}
      {refLine && (
        <div className="flow-tooltip-row">
          <span className="flow-swatch-line" />
          <span className="grow">{refLine.label}</span>
          <b>{format(refLine.value)}</b>
        </div>
      )}
    </>
  );
}

/** The chart's numbers as a table, behind a disclosure: the accessible and exact reading. */
export function DataTable({ days, series, total, format = String }: { days: string[]; series: ChartSeries[]; total?: boolean; format?: (v: number) => string }) {
  return (
    <details className="flow-table">
      <summary>{t('flow.table.show')}</summary>
      <div className="flow-table-scroll">
        <table>
          <thead>
            <tr>
              <th>{t('flow.table.day')}</th>
              {series.map((s) => (
                <th key={s.key}>{s.label}</th>
              ))}
              {total && <th>{t('flow.total')}</th>}
            </tr>
          </thead>
          <tbody>
            {days.map((d, i) => (
              <tr key={d}>
                <td>{dayLabel(d, true)}</td>
                {series.map((s) => (
                  <td key={s.key}>{format(s.values[i] ?? 0)}</td>
                ))}
                {total && <td>{format(series.reduce((sum, s) => sum + (s.values[i] ?? 0), 0))}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}
