import { ANTIGRAVITY_CONCURRENCY_PRESETS, AUTO_CONCURRENCY, CODEX_CONCURRENCY_PRESETS, CONCURRENCY_PRESETS, UNLIMITED_CONCURRENCY, concurrencyOptionLabel, agentLabel, type AgentFallbackState, type AntigravityLane, type CodexLane, type ConcurrencyInfo, type RunnerState } from '../shared/domain';
import { locale, t } from './i18n';

/**
 * Whether the header shows the runner pill, the runs counter plus the usage ticker (card #209): only while
 * a run of any agent is going. Idle, the pill leaves the header; the concurrency setting stays in Settings.
 */
export function showRunnerPill(runner: (Pick<RunnerState, 'running'> & Partial<Pick<RunnerState, 'fallback'>>) | null | undefined): boolean {
  // Also while an alternative agent stands in for one at its limit (D144): its usage stays in view.
  return !!runner && (runner.running > 0 || !!runner.fallback?.to);
}

/** The numbers behind the automatic limit: only here, the strip at the foot says it in plain words (card #746). */
function concurrencyDetail(c: ConcurrencyInfo): string[] {
  return c.detail ? [t('settings.conc.detail', { detail: c.detail })] : [];
}

/** Tooltip of the header counter, "N de <seletor>" (D83; no "rodando" since card #208). The automatic limit is never below one (MIN_RUNS). */
export function concurrencyTitle(c: ConcurrencyInfo | undefined): string {
  if (!c) return t('settings.conc.titleNone');
  if (c?.mode === 'auto') return [t('settings.conc.titleAuto', { limit: String(c.limit), reason: c.reason }), ...concurrencyDetail(c)].join('\n\n');
  if (c?.mode === 'unlimited') return t('settings.conc.titleUnlimited');
  if (c?.limit === 0) return t('settings.conc.titleZero');
  return t('settings.conc.titleFixed');
}

/** The setting the header selector shows as chosen (D83). */
export function concurrencyValue(c: ConcurrencyInfo): string {
  if (c.mode === 'auto') return AUTO_CONCURRENCY;
  if (c.mode === 'unlimited' || c.limit === null) return UNLIMITED_CONCURRENCY;
  return String(c.limit);
}

/**
 * The choices of the header selector: the presets, plus the current number when config.json holds one
 * outside them (3, 12), so the selector never shows a value it does not list. Auto carries its current
 * limit before the mode, so the header reads "1 de 3 (auto)" (asked on card #53, 2026-11-21).
 */
export function concurrencyOptions(c: ConcurrencyInfo): { value: string; label: string }[] {
  const current = concurrencyValue(c);
  const values = CONCURRENCY_PRESETS.includes(current) ? [...CONCURRENCY_PRESETS] : insertNumber(CONCURRENCY_PRESETS, current);
  return values.map((value) => ({
    value,
    label: value === AUTO_CONCURRENCY && c.mode === 'auto' ? `${c.limit} (auto)` : concurrencyOptionLabel(value),
  }));
}

/** The footer warning while the default agent is at its limit (D144): who, why, until when, and who runs in its place. */
export function fallbackText(fb: AgentFallbackState): string {
  const until = fb.limit.until ? t('settings.fb.until', { time: new Date(fb.limit.until * 1000).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' }) }) : '';
  const base = { from: agentLabel(fb.from), reason: fb.limit.reason, until };
  return fb.to ? t('settings.fb.warning', { ...base, to: agentLabel(fb.to) }) : t('settings.fb.warningNone', base);
}

/** The Codex CLI setting as the header selector shows it (D125): its fixed number or ∞. */
export function codexConcurrencyValue(lane: Pick<CodexLane, 'limit'>): string {
  return lane.limit === null ? UNLIMITED_CONCURRENCY : String(lane.limit);
}

/** Choices of the Codex CLI selector: the presets, plus a number from config.json outside them. */
export function codexConcurrencyOptions(lane: Pick<CodexLane, 'limit'>): { value: string; label: string }[] {
  const current = codexConcurrencyValue(lane);
  const values = CODEX_CONCURRENCY_PRESETS.includes(current) ? [...CODEX_CONCURRENCY_PRESETS] : insertNumber(CODEX_CONCURRENCY_PRESETS, current);
  return values.map((value) => ({ value, label: concurrencyOptionLabel(value) }));
}

/** The Antigravity CLI setting as the header selector shows it (D99): the runner's mode when it has one (D100), else the limit. */
export function antigravityConcurrencyValue(lane: Pick<AntigravityLane, 'limit' | 'concurrency'>): string {
  if (lane.concurrency) return concurrencyValue(lane.concurrency);
  return lane.limit === null ? UNLIMITED_CONCURRENCY : String(lane.limit);
}

/** Choices of the Antigravity CLI selector: auto with its current limit (D100), the presets, plus a number from config.json outside them. */
export function antigravityConcurrencyOptions(lane: Pick<AntigravityLane, 'limit' | 'concurrency'>): { value: string; label: string }[] {
  const current = antigravityConcurrencyValue(lane);
  const values = ANTIGRAVITY_CONCURRENCY_PRESETS.includes(current) ? [...ANTIGRAVITY_CONCURRENCY_PRESETS] : insertNumber(ANTIGRAVITY_CONCURRENCY_PRESETS, current);
  return values.map((value) => ({
    value,
    label: value === AUTO_CONCURRENCY && lane.concurrency?.mode === 'auto' ? `${lane.concurrency.limit} (auto)` : concurrencyOptionLabel(value),
  }));
}

/** Tooltip of the Antigravity CLI part of the counter: the automatic reason, the last quota reading and the last quota error. */
export function antigravityTitle(lane: AntigravityLane): string {
  const c = lane.concurrency;
  const parts = [c?.mode === 'auto' ? t('settings.conc.titleAntigravityAuto', { limit: String(c.limit), reason: c.reason }) : t('settings.conc.titleAntigravity')];
  if (c?.mode === 'auto') parts.push(...concurrencyDetail(c));
  if (lane.usage) {
    const time = new Date(lane.usage.observedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const models = Object.entries(lane.usage.models)
      .map(([id, q]) => `${id} ${Math.round(q.remaining * 100)}%`)
      .join(', ');
    parts.push(t('settings.conc.usageAntigravity', { time, models }));
  }
  if (lane.quota) {
    const time = new Date(lane.quota.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    parts.push(t('settings.conc.quotaAntigravity', { time, message: lane.quota.message }));
  }
  return parts.join('\n\n');
}

/** Puts a number among the presets in numeric order (between auto and ∞). */
export function insertNumber(presets: string[], value: string): string[] {
  const n = Number(value);
  const at = presets.findIndex((p) => p === UNLIMITED_CONCURRENCY || (p !== AUTO_CONCURRENCY && Number(p) > n));
  const out = [...presets];
  out.splice(at < 0 ? out.length : at, 0, value);
  return out;
}
