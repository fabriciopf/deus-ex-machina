import { useEffect, useState } from 'react';
import type { CodexUsageSnapshot, UsageSnapshot } from '../shared/domain';
import { AgentMark } from './AgentIcon';
import { tickerTrack, useTicker } from './ticker';
import { USAGE_TICK_MS, usageRows, usageRowsNeedMark, usageTitle, type UsageAgents, type UsageRow } from './usage-rows';

function Row({ row, mark }: { row: UsageRow; mark: boolean }) {
  return (
    <span className={'usage-row' + (row.tone ? ' ' + row.tone : '')}>
      {mark && <AgentMark agent={row.agent} />}
      {row.label}: <strong>{row.value}</strong>
      {row.pct !== null && (
        <span className="usage-bar" aria-hidden="true">
          <span className="usage-fill" style={{ width: `${row.pct}%` }} />
          {row.elapsed !== null && <span className="usage-elapsed" style={{ left: `${row.elapsed}%` }} />}
        </span>
      )}
      <span className={row.pct === null ? 'muted small' : undefined}>{row.note}</span>
    </span>
  );
}

/**
 * Second half of the runner pill (D83): "5 horas: 38% ▬ reset em 1h12" and "Semana: 12% ▬ reset em 3d05h",
 * one at a time, scrolling up every 5 seconds. Every line sits in the same column, so the pill is as wide
 * as the widest line and nothing else in the header moves when the line changes. Hovering holds the line.
 * Since the card #198 review the lines are those of every agent
 * with a run going (`agents`, the runner state), or of the default agent when none is. A line carries its
 * agent's mark only while the lines mix agents (card #352): otherwise the mark before "x de y" says it.
 */
export function UsageChip({ usage, codexUsage, agents }: { usage: UsageSnapshot | null; codexUsage?: CodexUsageSnapshot | null; agents?: UsageAgents | null }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 30000);
    return () => window.clearInterval(t);
  }, []);

  const rows = usageRows(usage, now, agents, codexUsage);
  const n = rows.length;
  const mark = usageRowsNeedMark(rows);
  // The ticker itself is shared with the Slack/e-mail notice at the foot (D146).
  const tick = useTicker(n, rows.map((r) => r.key).join('|'), USAGE_TICK_MS);
  const track = tickerTrack(rows);
  const step = tick.step;
  return (
    <span
      className="usage-part"
      title={usageTitle(usage, now, agents, codexUsage)}
      onMouseEnter={() => tick.hold(true)}
      onMouseLeave={() => tick.hold(false)}
    >
      <span className="usage-viewport">
        <span
          className={'usage-track' + (tick.animate ? ' animate' : '')}
          style={{ transform: `translateY(-${step * 1.5}em)` }}
          onTransitionEnd={tick.onTransitionEnd}
        >
          {track.map((r, i) => (
            <span key={r.key + '-' + i} className="usage-slot" aria-hidden={n > 1 && i === n ? true : undefined}>
              <Row row={r} mark={mark} />
            </span>
          ))}
        </span>
      </span>
    </span>
  );
}
