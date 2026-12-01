import { AGENTS, agentLabel, isAgentId, type AgentFallbackState, type AgentId, type AgentLimit, type AgyUsageWindow, type UsageSnapshot, type UsageWindow } from '../shared/domain.js';

/**
 * Alternative agent when the active one is at its limit (D144, card #424 comment). With `agentFallback`
 * on, a card whose agent is at its limit runs on the first agent of `fallbackAgents` that is not at its
 * own limit and is set up (OpenRouter connected with a model, Ollama with a model). The card keeps its
 * agent: the swap holds only for that run, and the next run checks again.
 *
 * What "at the limit" means for each agent, from the only signals the Board has:
 * - Claude Code: the plan reading of the runs' `rate_limit_event` (D83) says the 5-hour or the weekly
 *   window is rejected or full, in a window that has not reset yet; or a run ended on a usage-limit error.
 * - Antigravity CLI: the Google quota reading (D100) is empty, or a run ended on a quota error (D99).
 * - Codex CLI and OpenRouter: a run ended on a quota, rate-limit or credits error.
 * - Ollama: never; it is the person's own machine.
 * A note from an error has no reset time unless the plan reading gives one; it holds for NOTE_HOLD_MS,
 * then one run tries the agent again (and, still blocked, records a new note).
 */

/** How long an error note keeps an agent out when there is no reset time to go by. */
export const NOTE_HOLD_MS = 30 * 60 * 1000;
/** Utilization the Board reads as a full window. */
const FULL = 0.99;

/** A quota error a run ended on, kept per agent (setting `agentLimitNotes`). */
export interface AgentLimitNote {
  at: string;
  message: string;
  /** Unix seconds of the reset, when the error or the plan reading says it; null = NOTE_HOLD_MS after `at`. */
  until: number | null;
}

export type AgentLimitNotes = Partial<Record<AgentId, AgentLimitNote>>;

export interface LimitInput {
  now: number;
  /** Claude Code's plan reading (D83). */
  usage: UsageSnapshot | null;
  /** The Google quota window that limits the Antigravity runs (D100). */
  agyWindow: AgyUsageWindow | null;
  notes: AgentLimitNotes;
}

const clock = (unixSec: number) => new Date(unixSec * 1000).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });

function full(w: Pick<UsageWindow, 'utilization' | 'resetsAt'> & { status?: string | null }, now: number): boolean {
  return w.resetsAt * 1000 > now && (w.status === 'rejected' || w.utilization >= FULL);
}

/** Whether an agent is at its limit now, why, and until when (unix seconds; null = unknown). */
export function agentLimit(agent: AgentId, input: LimitInput): AgentLimit | null {
  const { now, usage, agyWindow, notes } = input;
  if (agent === 'ollama') return null;
  if (agent === 'claude') {
    if (usage?.sevenDay && full(usage.sevenDay, now)) return { agent, reason: `semana do plano em ${pct(usage.sevenDay.utilization)}`, until: usage.sevenDay.resetsAt };
    if (usage?.fiveHour && full(usage.fiveHour, now)) return { agent, reason: `sessão de 5h em ${pct(usage.fiveHour.utilization)}`, until: usage.fiveHour.resetsAt };
  }
  if (agent === 'antigravity' && agyWindow && full(agyWindow, now)) {
    return { agent, reason: `cota do Google do ${agyWindow.model} esgotada`, until: agyWindow.resetsAt };
  }
  const note = notes[agent];
  if (note) {
    const until = note.until ?? Math.floor((Date.parse(note.at) + NOTE_HOLD_MS) / 1000);
    if (until * 1000 > now) return { agent, reason: `a última execução parou no limite: ${note.message.slice(0, 160)}`, until };
  }
  return null;
}

/** The agents of the `fallbackAgents` setting, in order, known ids only, without repeats. */
export function fallbackList(value: string | null | undefined): AgentId[] {
  const ids = String(value ?? '')
    .split(/[,;\s]+/)
    .map((v) => v.trim().toLowerCase())
    .filter(isAgentId);
  return [...new Set(ids)];
}

export interface PickInput extends LimitInput {
  enabled: boolean;
  order: AgentId[];
  /** Whether an agent is set up to run at all (OpenRouter connected with a model, Ollama with a model). */
  ready: (agent: AgentId) => boolean;
}

/** The agent a run of `base` uses: `base`, or the first alternative free of limits when `base` is at its limit. */
export function pickAgent(base: AgentId, input: PickInput): { agent: AgentId; limit: AgentLimit | null } {
  if (!input.enabled) return { agent: base, limit: null };
  const limit = agentLimit(base, input);
  if (!limit) return { agent: base, limit: null };
  const alt = input.order.find((a) => a !== base && input.ready(a) && !agentLimit(a, input));
  return { agent: alt ?? base, limit };
}

/**
 * What the header and the footer warning show (D144): the default agent at its limit and the agent
 * the Board uses in its place (null = no alternative free and set up: the cards wait on the limit).
 * Null when the fallback is off or the default agent is free.
 */
export function fallbackState(defaultAgent: AgentId, input: PickInput): AgentFallbackState | null {
  if (!input.enabled) return null;
  const { agent, limit } = pickAgent(defaultAgent, input);
  if (!limit) return null;
  const limited = AGENTS.map((a) => agentLimit(a, input)).filter((l): l is AgentLimit => !!l);
  return { from: defaultAgent, to: agent === defaultAgent ? null : agent, limit, limited };
}

/** Every agent at its limit now, whether the fallback is on or not (Agentes → Geral lists them). */
export function limitedAgents(input: LimitInput): AgentLimit[] {
  return AGENTS.map((a) => agentLimit(a, input)).filter((l): l is AgentLimit => !!l);
}

/** The comment a swapped run leaves on the card. */
export function swapComment(base: AgentId, to: AgentId, limit: AgentLimit): string {
  const until = limit.until ? ` (renova às ${clock(limit.until)})` : '';
  return `${agentLabel(base)} está no limite: ${limit.reason}${until}. Esta execução roda no ${agentLabel(to)}, o agente alternativo da configuração; a próxima volta a conferir o limite.`;
}

/**
 * Whether a run's failure reads as the agent's usage limit (D144): Claude Code's "usage limit reached" /
 * "hit your limit", OpenRouter's 402 and "insufficient credits", and the quota words of D99.
 */
export function isLimitError(text: string | null | undefined): boolean {
  if (!text) return false;
  return /usage limit|hit your (?:usage )?limit|limit reached|\bquota\b|rate[ _-]?limit|resource[ _]exhausted|\b429\b|\b402\b|too many requests|insufficient credits?|out of credits|requires more credits/i.test(text);
}

/**
 * The reset time a Claude Code limit message carries: `Claude AI usage limit reached|1764540000`
 * (unix seconds after the bar). Null when there is none.
 */
export function limitResetFrom(text: string): number | null {
  const m = /limit reached\|(\d{10})\b/i.exec(text);
  return m ? Number(m[1]) : null;
}

function pct(u: number): string {
  return `${Math.round(u * 100)}%`;
}
