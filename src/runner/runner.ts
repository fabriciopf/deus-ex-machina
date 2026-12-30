import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { configForApp, paths } from '../config.js';
import type { AppContext, RunnerControl } from '../context.js';
import { nowIso } from '../db/index.js';
import { AUTO_CONCURRENCY, STATUS_LABELS, UNLIMITED_CONCURRENCY, runLane, type AgentFallbackState, type AgentLimit, type AgentId, type AgentQuotaNote, type Card, type ConcurrencyInfo, type ExecutionStatus, type Status, type UsageSnapshot } from '../shared/domain.js';
import { agentName, agentReady, buildLaunch, defaultAntigravityModel, isQuotaError, LaunchError, resolveAgent, type Launch } from './agents.js';
import { fallbackList, fallbackState, isLimitError, limitedAgents, limitResetFrom, pickAgent, swapComment, type AgentLimitNote, type AgentLimitNotes, type PickInput } from './fallback.js';
import { OpenRouterUsageTracker, type OpenRouterKeyUsage } from '../providers/openrouter.js';
import { ollamaStatus } from '../providers/ollama.js';
import { AGY_RATE_LOOKBACK_MINUTES, AgyQuotaTracker, decideAgyAuto, limitingWindow, quotaFor } from './agy-quota.js';
import { BurnMeter, decideAuto, typicalRunMinutes, type RunTiming } from './auto-concurrency.js';
import { antigravityInUse } from '../service/runner-state.js';
import { isAlive, killTree, processStartTimes, spawnDetached } from './process.js';
import { buildSystemPrompt, buildUserPrompt, formatUserComments, splitCandidate, type PromptKind } from './prompt.js';
import { applyEvent, emptyState, parseLine, type StreamState } from './stream.js';
import { FileTail, readTail } from './tail.js';
import { gitHandoff, handoffBase, useHandoff, type HandoffInfo } from './handoff.js';
import { ensureWorkdir } from './worktree.js';
import { adoptWorktree } from '../project/adopt.js';
import { installRunHooks } from './push-guard.js';
import { boardEnvVars, CLI_NAME } from '../shared/brand.js';

interface ActiveRun {
  executionId: number;
  cardId: number;
  /** Which concurrency limit the run counts against (D99). */
  lane: AgentId;
  /** The agent chosen at launch, the alternative one included (D144); absent on a reattached run. */
  agent?: AgentId;
  pid: number | null;
  cancelled: boolean;
  /** Why it was stopped, when not by the user (a publication). */
  cancelReason?: string;
  timedOut: boolean;
  /** The Board is closing: stop following the run and leave its process running (D45). */
  detached: boolean;
  timer: NodeJS.Timeout | null;
}

interface RunningRow {
  id: number;
  card_id: number;
  agent: string | null;
  pid: number | null;
  spawned_at: string | null;
  transcript_path: string | null;
  stream_offset: number | null;
}

/** How often a followed transcript is read. */
const POLL_MS = 250;

/**
 * The plan usage kept on a run at its start and end (D126), to show how much it moved the windows.
 * Only Claude Code runs: the windows are Claude's plan, which an Antigravity run does not spend.
 */
/**
 * 1 when another run overlapped this one (its start before this run's end, passed as the parameter, and
 * its end after this run's start, or still going): part of the move of the windows is then theirs (D126).
 */
export const USAGE_SHARED_SQL = `(SELECT COUNT(*) > 0 FROM executions o WHERE o.id <> executions.id
  AND o.started_at < ? AND (o.ended_at IS NULL OR o.ended_at > executions.started_at))`;

const usageJson = (u: UsageSnapshot | null | undefined, agent: string | null | undefined) =>
  u && runLane(agent) === 'claude' ? JSON.stringify(u) : null;
/** A live pid is the run's process only if it started this close to the recorded spawn time. */
export const PID_MATCH_MS = 15000;

const stderrFile = (executionId: number) => path.join(paths.runs(), String(executionId), 'stderr.log');

/** The stream state up to a byte offset of the transcript, rebuilt silently (no live-view lines). */
function replayState(transcriptPath: string, upTo?: number): StreamState {
  const state = emptyState();
  let raw: Buffer;
  try {
    raw = fs.readFileSync(transcriptPath);
  } catch {
    return state;
  }
  for (const line of raw.subarray(0, upTo ?? raw.length).toString('utf8').split(/\r?\n/)) {
    const ev = parseLine(line);
    if (ev) applyEvent(state, ev);
  }
  return state;
}

/** Tools a run may never use, by git policy. Prefix patterns are best effort, see DECISIONS.md. */
const samePath = (a: string, b: string) => {
  const n = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  return n(a) === n(b);
};


/**
 * Environment of a run. CLAUDE_CODE_ENTRYPOINT is set after the spread so the run does not depend on
 * where the Board was started: `claude -p` alone reports `sdk-cli`, which hides the Artifact tool (D60).
 */
/** Environment of a run of any agent: the Board's own, the launch's additions and removals, then the Board variables. */
export function launchEnv(base: NodeJS.ProcessEnv, launch: Pick<Launch, 'env' | 'unsetEnv'>, extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, ...extra, ...launch.env };
  for (const key of launch.unsetEnv) if (!(key in launch.env)) delete env[key];
  return env;
}

export function runEnv(base: NodeJS.ProcessEnv, entrypoint: string, extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, ...extra };
  if (entrypoint) env.CLAUDE_CODE_ENTRYPOINT = entrypoint;
  delete env.CLAUDECODE;
  return env;
}

export { disallowedTools } from './agents.js';

export class Runner implements RunnerControl {
  private timer: NodeJS.Timeout | null = null;
  private nudgeTimer: NodeJS.Timeout | null = null;
  private active = new Map<number, ActiveRun>();
  private inflight = new Set<Promise<void>>();
  private closed = false;
  private meter = new BurnMeter();
  /** The Antigravity pace learns from its own runs and from the readings of the Google quota (D100). */
  private agyMeter = new BurnMeter(AGY_RATE_LOOKBACK_MINUTES);
  private agyQuota: AgyQuotaTracker;
  private lastConcurrency = '';
  /** The OpenRouter key's own limit, read while OpenRouter is in use (D144). */
  private orUsage = new OpenRouterUsageTracker();
  /** Whether the Ollama server answered the last check (D144); null = not checked yet, taken as up. */
  private ollamaUp: boolean | null = null;
  private ollamaCheckedAt = 0;

  constructor(private ctx: AppContext) {
    this.agyQuota = new AgyQuotaTracker(ctx.service, ctx.bus, () => this.ctx.config, path.join(paths.runs(), 'agy-quota'), (reading) => {
      const q = quotaFor(reading, defaultAntigravityModel(this.ctx.config));
      if (q) this.agyMeter.sampleWindow(1 - q.quota.remaining, q.quota.resetsAt, Date.parse(reading.observedAt));
    });
  }

  // ---------- lifecycle ----------

  start(): void {
    this.recover();
    this.cleanupTranscripts();
    this.reschedule();
    this.nudge();
  }

  reschedule(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => this.tick(), Math.max(5, this.ctx.config.heartbeatSeconds) * 1000);
    this.timer.unref?.();
  }

  /**
   * Stops following the runs and starting new ones. The runs themselves keep going: their output
   * lands in the transcript, and the next start picks them up again (D45). "Parar" is what kills one.
   */
  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    if (this.nudgeTimer) clearTimeout(this.nudgeTimer);
    for (const run of this.active.values()) {
      run.detached = true;
      if (run.timer) clearTimeout(run.timer);
    }
    await this.drain(10000);
  }

  /** Runs this Board is following right now (tests and diagnostics). */
  activeRuns(): { cardId: number; executionId: number; pid: number | null }[] {
    return [...this.active.values()].map((r) => ({ cardId: r.cardId, executionId: r.executionId, pid: r.pid }));
  }

  /** Waits until no run is in flight (tests and shutdown). */
  async drain(timeoutMs = 120000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.inflight.size && Date.now() < deadline) {
      await Promise.race([Promise.allSettled([...this.inflight]), new Promise((r) => setTimeout(r, 200))]);
    }
  }

  isPaused(): boolean {
    return this.ctx.service.getSetting('runnerPaused', false);
  }

  setPaused(paused: boolean): void {
    this.ctx.service.setSetting('runnerPaused', paused);
    if (!paused) this.nudge();
  }

  nudge(): void {
    if (this.nudgeTimer) clearTimeout(this.nudgeTimer);
    this.nudgeTimer = setTimeout(() => this.tick(), 150);
    this.nudgeTimer.unref?.();
  }

  async stop(cardId: number, reasonMd?: string): Promise<boolean> {
    const run = this.active.get(cardId);
    if (run) {
      run.cancelled = true;
      run.cancelReason = reasonMd;
      if (run.pid) await killTree(run.pid);
      return true;
    }
    // A run the DB still thinks is running but this process does not own (stale after a crash).
    const stale = this.ctx.db.prepare("SELECT id FROM executions WHERE card_id = ? AND status = 'running'").get(cardId) as { id: number } | undefined;
    if (!stale) return false;
    this.closeOrphan(stale.id, cardId, 'cancelled', reasonMd ?? 'Execução parada por você (o processo não estava sob controle deste Board).');
    return true;
  }

  // ---------- heartbeat ----------

  /**
   * How many Claude Code runs may be going now: the fixed number from settings (0 included), no
   * ceiling, or the automatic pace (D47, D83). Antigravity CLI runs do not spend the Claude plan and
   * have their own limit (D99), so they are left out here and in the BurnMeter.
   */
  concurrency(now = Date.now()): ConcurrencyInfo {
    const setting = this.ctx.config.maxConcurrency;
    if (setting === UNLIMITED_CONCURRENCY) return { mode: 'unlimited', limit: null, reason: '' };
    if (setting !== AUTO_CONCURRENCY) return { mode: 'fixed', limit: Math.max(0, Math.floor(Number(setting)) || 0), reason: '' };
    return decideAuto({ usage: this.ctx.usage?.get() ?? null, now, rate: this.meter.measure(now), runs: this.runTiming(now) });
  }

  /**
   * How many Antigravity CLI runs may be going now (D99): the fixed number, no ceiling, or the
   * automatic pace by the Google quota (D100), which has its own meter and its own run timing.
   */
  antigravityConcurrency(now = Date.now()): ConcurrencyInfo {
    const setting = this.ctx.config.antigravityConcurrency;
    if (setting === UNLIMITED_CONCURRENCY) return { mode: 'unlimited', limit: null, reason: '' };
    if (setting !== AUTO_CONCURRENCY) return { mode: 'fixed', limit: Math.max(0, Math.floor(Number(setting)) || 0), reason: '' };
    return decideAgyAuto({
      reading: this.agyQuota.get(),
      model: defaultAntigravityModel(this.ctx.config),
      now,
      rate: this.agyMeter.measure(now),
      runs: this.runTiming(now, 'antigravity'),
    });
  }

  /** Codex CLI runs that may be going at the same time (D125): a fixed number or no ceiling; null = no ceiling. */
  codexLimit(): number | null {
    return fixedLimit(this.ctx.config.codexConcurrency);
  }

  /** OpenRouter and Ollama runs that may be going at the same time (D143), each against its own fixed limit. */
  gatewayLimit(lane: 'openrouter' | 'ollama'): number | null {
    return fixedLimit(lane === 'openrouter' ? this.ctx.config.openrouterConcurrency : this.ctx.config.ollamaConcurrency);
  }

  /** Antigravity CLI runs that may be going at the same time; null = no ceiling. */
  antigravityLimit(now = Date.now()): number | null {
    return this.antigravityConcurrency(now).limit;
  }

  // ---------- alternative agent (D144) ----------

  private pickInput(now = Date.now()): PickInput {
    const config = this.ctx.config;
    const notes: AgentLimitNotes = { ...this.ctx.service.getSetting<AgentLimitNotes>('agentLimitNotes', {}) };
    // The quota note of D99 counts as an Antigravity note too.
    const agyNote = this.ctx.service.getSetting<AgentQuotaNote | null>('antigravityQuota', null);
    if (agyNote && !notes.antigravity) notes.antigravity = { at: agyNote.at, message: agyNote.message, until: null };
    return {
      now,
      usage: this.ctx.usage?.get() ?? null,
      agyWindow: limitingWindow(this.agyQuota.get(), defaultAntigravityModel(config), now),
      notes,
      enabled: config.agentFallback,
      order: fallbackList(config.fallbackAgents),
      // An Ollama that did not answer the last check is not an alternative: its runs would only fail.
      ready: (agent) => agentReady(agent, config) && !(agent === 'ollama' && this.ollamaUp === false),
    };
  }

  /** The agent a card's next run uses: its own, or the alternative when that one is at its limit (D144). */
  effectiveAgent(card: Pick<Card, 'agent'>, now = Date.now()): { agent: AgentId; base: AgentId; limit: AgentLimit | null } {
    const base = resolveAgent(card, this.ctx.config);
    const { agent, limit } = pickAgent(base, this.pickInput(now));
    return { agent, base, limit };
  }

  /** The default agent at its limit and the agent used in its place, for the header and the footer warning (D144). */
  fallbackState(now = Date.now()): AgentFallbackState | null {
    return fallbackState(resolveAgent({ agent: null }, this.ctx.config), this.pickInput(now));
  }

  /** Every agent at its limit now (D144). */
  limitedAgents(now = Date.now()): AgentLimit[] {
    return limitedAgents(this.pickInput(now));
  }

  /** The OpenRouter key's limit, last reading (D144). */
  openRouterUsage(): OpenRouterKeyUsage | null {
    return this.orUsage.get();
  }

  /** Checks the Ollama server at most once a minute while it may take a card as the alternative (D144). */
  private maybeCheckOllama(now = Date.now()): void {
    const config = this.ctx.config;
    if (!config.agentFallback || !config.ollamaModel || !fallbackList(config.fallbackAgents).includes('ollama')) return;
    if (now - this.ollamaCheckedAt < 60_000) return;
    this.ollamaCheckedAt = now;
    void ollamaStatus(config.ollamaUrl)
      .then((s) => {
        if (this.ollamaUp === s.reachable) return;
        this.ollamaUp = s.reachable;
        this.ctx.bus.publish({ type: 'runner.changed' });
      })
      .catch(() => undefined);
  }

  /** Records (or clears) that an agent's run stopped on its limit (D144). */
  private setLimitNote(agent: AgentId, note: AgentLimitNote | null): void {
    const { service, bus } = this.ctx;
    const notes = { ...service.getSetting<AgentLimitNotes>('agentLimitNotes', {}) };
    if (!note && !notes[agent]) return;
    if (note) notes[agent] = note;
    else delete notes[agent];
    service.setSetting('agentLimitNotes', notes);
    bus.publish({ type: 'runner.changed' });
  }

  /** Last reading of the Google quota (D100). */
  antigravityUsage() {
    return this.agyQuota.get();
  }

  /** The quota that limits the Antigravity runs, as one window for the header (card #198 review). */
  antigravityWindow(now = Date.now()) {
    return limitingWindow(this.agyQuota.get(), defaultAntigravityModel(this.ctx.config), now);
  }

  /**
   * In automatic mode, reads the Google quota when it is due: none yet, or the last one is stale while
   * Antigravity is in use. The tracker never reads twice within its minimum interval (each reading is
   * a model turn paid from that quota).
   */
  private maybeReadAgyQuota(force = false): void {
    if (this.closed || this.ctx.config.antigravityConcurrency !== AUTO_CONCURRENCY) return;
    if (!force && !this.agyQuota.isStale()) return;
    if (!force && this.activeOf('antigravity') === 0 && !antigravityInUse(this.ctx.db, this.ctx.config.defaultAgent)) return;
    void this.agyQuota.refresh().catch(() => {});
  }

  /** Runs this Board follows that count against an agent's limit. */
  private activeOf(lane: AgentId): number {
    let n = 0;
    for (const r of this.active.values()) if (r.lane === lane) n++;
    return n;
  }

  /** The automatic pace learns from Claude Code runs only: an Antigravity run does not move the 5-hour window (D99). */
  private updateMeter(): void {
    this.meter.setRunning(this.activeOf('claude'));
    this.agyMeter.setRunning(this.activeOf('antigravity'));
  }

  /** How long the runs of one agent in progress have been going, and how long one usually takes (last 40 finished). */
  private runTiming(now: number, lane: AgentId = 'claude'): RunTiming {
    const minutes = (from: string, to: number) => (to - Date.parse(from)) / 60000;
    // A run without an agent is from before D92, so Claude Code; "gemini" is the agent D93 replaced.
    const filter = lane === 'claude' ? "(agent IS NULL OR agent = 'claude')" : lane === 'antigravity' ? "agent IN ('antigravity', 'gemini')" : `agent = '${lane}'`;
    const running = this.ctx.db.prepare(`SELECT started_at FROM executions WHERE status = 'running' AND ${filter}`).all() as { started_at: string }[];
    const finished = this.ctx.db
      .prepare(`SELECT started_at, ended_at FROM executions WHERE ended_at IS NOT NULL AND ${filter} ORDER BY id DESC LIMIT 40`)
      .all() as { started_at: string; ended_at: string }[];
    return {
      ages: running.map((r) => Math.max(0, minutes(r.started_at, now))).filter(Number.isFinite),
      typicalMinutes: typicalRunMinutes(finished.map((r) => minutes(r.started_at, Date.parse(r.ended_at)))),
    };
  }

  /**
   * Starts as many queued cards as concurrency allows, each against its agent's limit (D99): with the
   * Claude Code side full, an Antigravity card further down the queue still starts. Returns how many started.
   */
  tick(): number {
    if (this.closed) return 0;
    const { limit, reason, detail } = this.concurrency();
    const agy = this.antigravityConcurrency();
    const limits: Record<AgentId, number | null> = {
      claude: limit,
      antigravity: agy.limit,
      codex: this.codexLimit(),
      openrouter: this.gatewayLimit('openrouter'),
      ollama: this.gatewayLimit('ollama'),
    };
    this.maybeReadAgyQuota();
    this.maybeCheckOllama();
    const fallback = this.fallbackState();
    // The OpenRouter key's limit is read only while OpenRouter is in use (D144).
    if (this.activeOf('openrouter') > 0 || fallback?.to === 'openrouter' || this.ctx.config.defaultAgent === 'openrouter') {
      this.orUsage.maybeRefresh(() => this.ctx.bus.publish({ type: 'runner.changed' }));
    }
    // The automatic limit moves with time and usage: let the header know when it changes.
    const key = `${limit}|${reason}|${detail}|${agy.limit}|${agy.reason}|${agy.detail}|${limits.codex}|${limits.openrouter}|${limits.ollama}|${fallback?.from}>${fallback?.to}`;
    if (key !== this.lastConcurrency) {
      this.lastConcurrency = key;
      this.ctx.bus.publish({ type: 'runner.changed' });
    }
    // A publication holds new runs apart from the user's pause, so it never undoes a pause of theirs.
    if (this.isPaused() || this.ctx.service.getSetting('publishHold', false)) return 0;
    const free = (lane: AgentId) => limits[lane] === null || this.activeOf(lane) < limits[lane]!;
    let started = 0;
    for (;;) {
      const card = this.ctx.service.nextReadyCard((c) => free(runLane(this.effectiveAgent(c).agent)));
      if (!card || this.active.has(card.id)) break;
      this.launch(card);
      started++;
    }
    return started;
  }

  private launch(card: Card): void {
    const { db, service, bus } = this.ctx;
    const resume = !!card.claudeSessionId;
    const kind: PromptKind = !resume ? 'first' : ((card.nextPromptKind as PromptKind | null) ?? 'requeue');
    const nextPrompt = card.nextPrompt;

    // Synchronous bookkeeping first, so the next tick cannot pick the same card. The agent is written
    // now, not when the work dir is ready, so the counter by agent (D99) is right from the start.
    // The card's agent, or the alternative when that one is at its limit (D144).
    const swap = this.effectiveAgent(card);
    const agent = swap.agent;
    const r = db
      .prepare(
        `INSERT INTO executions (card_id, started_at, status, prompt_kind, claude_session_id, agent, tokens_input, tokens_cache_write, tokens_cache_read, usage_start_json)
          VALUES (?, ?, 'running', ?, ?, ?, 0, 0, 0, ?)`,
      )
      .run(card.id, nowIso(), kind, resume ? card.claudeSessionId : null, agent, usageJson(this.ctx.usage?.get(), agent));
    const executionId = Number(r.lastInsertRowid);
    const run: ActiveRun = { executionId, cardId: card.id, lane: runLane(agent), agent, pid: null, cancelled: false, timedOut: false, detached: false, timer: null };
    this.active.set(card.id, run);
    this.updateMeter();
    if (swap.limit && agent !== swap.base) service.addComment(card.id, { author: 'system', kind: 'comment', executionId, bodyMd: swapComment(swap.base, agent, swap.limit) });
    service.setNextPrompt(card.id, null, null);
    // The card may be renamed during the run; keep what the user wrote first.
    service.snapshotOriginal(card.id);
    service.moveCard(card.id, { status: 'running', reason: 'runner' }, 'system');
    service.recordEvent(card.id, 'execution_started', { executionId, kind }, 'system');
    bus.publish({ type: 'execution.started', cardId: card.id, executionId });

    this.track(run, this.execute(card, run, kind, nextPrompt));
  }

  /** Keeps a followed run in `active` and `inflight` until it ends or the Board closes. */
  private track(run: ActiveRun, work: Promise<void>): void {
    const p = work
      .catch((err) => this.finish(run, emptyState(), { forcedStatus: 'error', errorMd: `Falha interna do runner: ${(err as Error).message}` }))
      .finally(() => {
        if (run.timer) clearTimeout(run.timer);
        this.active.delete(run.cardId);
        this.updateMeter();
        this.inflight.delete(p);
        this.nudge();
      });
    this.inflight.add(p);
  }

  private armTimeout(run: ActiveRun, startedAtMs: number): void {
    const minutes = this.ctx.config.runTimeoutMinutes;
    if (!(minutes > 0)) return;
    const remaining = Math.max(0, startedAtMs + Math.max(0.05, minutes) * 60000 - Date.now());
    run.timer = setTimeout(() => {
      run.timedOut = true;
      if (run.pid) void killTree(run.pid);
    }, remaining);
  }

  /**
   * Reads what the run's process appends to the transcript, from `offset`, until the process ends
   * (true) or the Board closes (false). The offset read so far is saved, so a restart resumes there.
   */
  private async follow(run: ActiveRun, state: StreamState, transcriptPath: string, offset: number, ended: () => boolean): Promise<boolean> {
    const { db, bus } = this.ctx;
    const updateProgress = db.prepare(
      `UPDATE executions SET turns = ?, tokens_in = ?, tokens_out = ?, tokens_input = ?, tokens_cache_write = ?, tokens_cache_read = ?,
         claude_session_id = COALESCE(?, claude_session_id) WHERE id = ?`,
    );
    const saveOffset = db.prepare('UPDATE executions SET stream_offset = ? WHERE id = ?');
    const tail = new FileTail(transcriptPath, offset);
    let saved = offset;
    const handle = (line: string) => {
      const ev = parseLine(line);
      if (!ev) return;
      const human = applyEvent(state, ev);
      if (ev.type === 'assistant' || ev.type === 'result' || (ev.type === 'system' && ev.subtype === 'init')) {
        const p = state.tokenParts;
        updateProgress.run(state.turns, state.tokensIn, state.tokensOut, p.input, p.cacheWrite, p.cacheRead, state.sessionId, run.executionId);
      }
      if (human) bus.publish({ type: 'execution.progress', cardId: run.cardId, executionId: run.executionId, data: { line: human } });
      // Only Claude Code's own runs read the plan: an OpenRouter or Ollama run is Claude Code on another endpoint (D143).
      if (ev.type === 'rate_limit_event' && run.lane === 'claude' && this.ctx.usage?.update(ev.rate_limit_info)) this.meter.sample(this.ctx.usage.get());
      if (ev.type === 'codex_rate_limit_event' && run.lane === 'codex') this.ctx.usage?.updateCodex(ev.rate_limits);
    };
    const drainLines = (all: boolean) => {
      for (const line of tail.read(all)) handle(line);
      if (tail.offset !== saved) {
        saveOffset.run(tail.offset, run.executionId);
        saved = tail.offset;
      }
    };
    for (;;) {
      drainLines(false);
      if (run.detached) return false;
      if (ended()) {
        drainLines(true);
        return true;
      }
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  }

  /** The process's stderr, also kept at the end of the transcript when there is any. */
  private collectStderr(executionId: number, transcriptPath: string): string {
    const text = readTail(stderrFile(executionId));
    if (text.trim()) fs.appendFileSync(transcriptPath, JSON.stringify({ type: 'board_stderr', text }) + '\n');
    return text;
  }

  private async execute(card: Card, run: ActiveRun, initialKind: PromptKind, nextPrompt: string | null): Promise<void> {
    let kind = initialKind;
    const { db, service, bus } = this.ctx;
    // The project's own push policy and protected branches (card #122) over the settings: the prompt, the
    // agent's deny rules and both git hooks below read the same values.
    const config = configForApp(this.ctx.config, card.appId ? service.listApps(true).find((a) => a.id === card.appId) : null);

    let workdir;
    try {
      workdir = ensureWorkdir(card, config);
    } catch (err) {
      return this.finish(run, emptyState(), { forcedStatus: 'error', errorMd: (err as Error).message });
    }
    service.setRunFields(card.id, { worktreePath: workdir.worktreePath, branch: workdir.branch });
    for (const note of [workdir.baseNote, workdir.guardNote]) {
      if (note) service.addComment(card.id, { author: 'system', kind: 'comment', executionId: run.executionId, bodyMd: note });
    }
    // A worktree just created runs the project's setup (.dexm/project.yml, card #121). A failure is
    // reported on the card and the run goes on: the agent can fix what the setup did not do.
    if (workdir.created && workdir.worktreePath && this.ctx.project) {
      const note = await this.ctx.project.setup(card, workdir.worktreePath, workdir.branch);
      if (note) service.addComment(card.id, { author: 'system', kind: 'comment', executionId: run.executionId, bodyMd: note });
    }
    // The card's agent (D92, D93, D125): Claude Code unless the card or the settings choose Antigravity CLI or Codex CLI.
    const agent = run.agent ?? resolveAgent(card, config);
    // A session only exists under the folder it started in, and only in the agent that started it.
    // When the starting folder changed (the workspace was configured after the card first ran), or the
    // card moved to another agent, resuming would fail: start a new session instead, carrying the card
    // history in the prompt.
    let resumeId = card.claudeSessionId;
    if (resumeId) {
      const prev = db
        .prepare('SELECT cwd, agent FROM executions WHERE card_id = ? AND id != ? AND cwd IS NOT NULL ORDER BY id DESC LIMIT 1')
        .get(card.id, run.executionId) as { cwd: string; agent: string | null } | undefined;
      const prevAgent = prev ? ((prev.agent as AgentId | null) ?? 'claude') : agent;
      let why: string | null = null;
      if (prev?.cwd && !samePath(prev.cwd, workdir.cwd)) why = `a pasta de partida mudou de \`${prev.cwd}\` para \`${workdir.cwd}\``;
      else if (prevAgent !== agent) why = `o agente mudou de ${agentName(prevAgent)} para ${agentName(agent)}`;
      if (why) {
        resumeId = null;
        kind = 'moved';
        service.addComment(card.id, {
          author: 'system',
          kind: 'comment',
          executionId: run.executionId,
          bodyMd: `Sessão nova: ${why}. O histórico do card vai no prompt.`,
        });
        db.prepare('UPDATE executions SET prompt_kind = ? WHERE id = ?').run(kind, run.executionId);
      }
    }
    db.prepare('UPDATE executions SET cwd = ?, agent = ? WHERE id = ?').run(workdir.cwd, agent, run.executionId);

    const detail = service.getCardDetail(card.id);
    const previousRuns = detail.executions.filter((e) => e.id !== run.executionId);
    // Taking a delivered card back opens a new session with the handoff package (D129), unless the
    // card or the settings ask for --resume. The previous session is not reread on every turn.
    let handoff: HandoffInfo | null = null;
    if (resumeId && useHandoff(kind, card, config, previousRuns.at(-1))) {
      handoff = {
        lastSummary: [...previousRuns].reverse().find((e) => e.summaryMd?.trim())?.summaryMd ?? null,
        git: workdir.branch ? gitHandoff(workdir.workArea, handoffBase(card, config.defaultBaseBranch)) : null,
      };
      resumeId = null;
    }
    const sessionMode = handoff ? 'handoff' : resumeId ? 'resume' : 'new';
    db.prepare('UPDATE executions SET session_mode = ? WHERE id = ?').run(sessionMode, run.executionId);
    // What the prompt carries; comments written from now on reach the run by the MCP tools (D104).
    service.markCommentsDelivered(card.id, run.executionId, detail.comments.reduce((max, c) => Math.max(max, c.id), 0), 'prompt');
    const promptInput = {
      config,
      detail,
      apps: service.listApps(true),
      labels: service.listLabels(),
      repositories: service.listRepositories(),
      cwd: workdir.workArea,
      startDir: workdir.cwd,
      branch: workdir.branch,
      split: kind === 'first' ? splitCandidate(detail, config) : null,
      siblings: detail.parent ? service.subtasksOf(detail.parent.id).filter((t) => t.id !== card.id) : [],
      // A resumed session already saw the comments from before its previous run (D94); a handoff
      // session gets them too, but apart from the new ones (D129).
      commentsSince: resumeId || handoff ? (previousRuns.at(-1)?.startedAt ?? null) : null,
      handoff,
    };
    const systemPrompt = buildSystemPrompt(promptInput);
    const userPrompt = buildUserPrompt(kind, promptInput, nextPrompt);

    const runDir = path.join(paths.runs(), String(run.executionId));
    fs.mkdirSync(runDir, { recursive: true });
    // The push lock in git for this run, with or without a worktree (D112): core.hooksPath through the environment.
    const runHooks = installRunHooks(runDir, card.id, config);
    if (runHooks.note) service.addComment(card.id, { author: 'system', kind: 'comment', executionId: run.executionId, bodyMd: runHooks.note });
    const boardUrl = `http://127.0.0.1:${config.port}`;
    const sessionId = resumeId ?? randomUUID();
    let launch: Launch;
    try {
      launch = buildLaunch(agent, {
        config,
        card,
        executionId: run.executionId,
        runDir,
        boardUrl,
        cwd: workdir.cwd,
        systemPrompt,
        userPrompt,
        resumeId,
        sessionId,
        // Same name on the card and on the Claude Code session (shown in VS Code and in `claude --resume`).
        sessionName: service.getCard(card.id).sessionName,
        addDirs: workdir.addDirs,
        app: card.appId ? (service.listApps(true).find((a) => a.id === card.appId) ?? null) : null,
      });
    } catch (err) {
      // OpenRouter without a key, or a gateway with no model (D143): the card says what to set.
      if (err instanceof LaunchError) return this.finish(run, emptyState(), { forcedStatus: 'error', errorMd: err.message });
      throw err;
    }
    db.prepare('UPDATE executions SET model = ?, effort = ? WHERE id = ?').run(launch.model, launch.effort, run.executionId);

    const transcriptPath = path.join(paths.transcripts(), `${run.executionId}.jsonl`);
    fs.writeFileSync(transcriptPath, JSON.stringify({ type: 'board_prompt', kind, prompt: userPrompt, at: nowIso() }) + '\n');
    // An agent that picks its own session id (Antigravity CLI) reports it in the stream; until then the
    // card holds no session, so a run that dies before starting one is not resumed with another agent's id.
    const knownSession = launch.presetSession || resumeId ? sessionId : null;
    db.prepare('UPDATE executions SET transcript_path = ?, claude_session_id = ? WHERE id = ?').run(transcriptPath, knownSession, run.executionId);
    service.setRunFields(card.id, { claudeSessionId: knownSession });

    const env = launchEnv(process.env, launch, {
      ...runHooks.env,
      ...boardEnvVars({ CARD_ID: String(card.id), EXECUTION_ID: String(run.executionId), URL: boardUrl }),
    });

    // The process writes the stream straight into the transcript and reads the prompt from a file,
    // so nothing ties it to this Board: a restart leaves it running and the next start follows it (D45).
    const promptFile = path.join(runDir, 'prompt.txt');
    fs.writeFileSync(promptFile, launch.stdin);
    const startOffset = fs.statSync(transcriptPath).size;
    const state = emptyState();
    let exited = false;
    let code: number | null = null;
    let spawnError: Error | null = null;
    try {
      const child = spawnDetached(launch.bin, launch.args, {
        cwd: workdir.cwd,
        env,
        stdinFile: promptFile,
        stdoutFile: transcriptPath,
        stderrFile: stderrFile(run.executionId),
      });
      child.on('error', (err) => {
        spawnError = err;
        exited = true;
      });
      child.on('exit', (c) => {
        code = c;
        exited = true;
      });
      run.pid = child.pid ?? null;
    } catch (err) {
      spawnError = err as Error;
      exited = true;
    }
    db.prepare('UPDATE executions SET pid = ?, spawned_at = ?, stream_offset = ? WHERE id = ?').run(run.pid, nowIso(), startOffset, run.executionId);
    this.armTimeout(run, Date.now());

    if (!(await this.follow(run, state, transcriptPath, startOffset, () => exited))) return;
    if (run.timer) clearTimeout(run.timer);
    const stderr = this.collectStderr(run.executionId, transcriptPath);

    if (spawnError) {
      return this.finish(run, state, {
        forcedStatus: 'error',
        errorMd: `Não consegui iniciar o ${agentName(launch.agent)} ("${launch.bin}"): ${spawnError.message}. Confira o executável nas configurações e rode "${CLI_NAME} doctor".`,
      });
    }
    return this.finish(run, state, { exitCode: code, stderr });
  }

  /** Decides the execution status and where the card goes, from flags, the MCP outcome and the stream. */
  private finish(
    run: ActiveRun,
    state: StreamState,
    opts: { forcedStatus?: ExecutionStatus; errorMd?: string; exitCode?: number | null; stderr?: string },
  ): void {
    const { db, service, bus, config } = this.ctx;
    const row = db.prepare('SELECT outcome, summary_md, agent FROM executions WHERE id = ?').get(run.executionId) as
      | { outcome: string | null; summary_md: string | null; agent: string | null }
      | undefined;
    const outcome = row?.outcome ?? null;
    // Messages name the agent that ran: "o Claude" for Claude Code (every run before D92), else that agent.
    const who =
      row?.agent === 'antigravity'
        ? 'o Antigravity'
        : row?.agent === 'gemini'
          ? 'o Gemini'
          : row?.agent === 'codex'
            ? 'o Codex'
            : row?.agent === 'openrouter'
              ? 'o Claude Code (OpenRouter)'
              : row?.agent === 'ollama'
                ? 'o Claude Code (Ollama)'
                : 'o Claude';
    const Who = who.charAt(0).toUpperCase() + who.slice(1);
    let status: ExecutionStatus;
    let target: Status;
    let errorMd: string | null = opts.errorMd ?? null;
    let summary: string | null = row?.summary_md ?? null;
    let unreported = false;
    const subtype = state.result?.subtype ?? '';

    if (opts.forcedStatus) {
      status = opts.forcedStatus;
      target = 'waiting_user';
    } else if (run.cancelled) {
      status = 'cancelled';
      target = 'waiting_user';
      errorMd = run.cancelReason ?? 'Execução parada por você. Use "Tentar de novo" para continuar a mesma sessão.';
    } else if (run.timedOut) {
      status = 'timeout';
      target = 'waiting_user';
      errorMd = `Tempo esgotado: a execução passou de ${config.runTimeoutMinutes} min e foi encerrada. Use "Tentar de novo" para continuar de onde parou, ou zere o tempo máximo nas configurações.`;
    } else if (outcome === 'question') {
      status = 'waiting_user';
      target = 'waiting_user';
    } else if (outcome === 'review') {
      status = 'success';
      target = 'review';
    } else if (outcome === 'third_party' || outcome === 'split') {
      // A split card waits there for its tasks.
      status = 'success';
      target = 'waiting_third_party';
    } else if (subtype === 'success' && !state.result?.isError) {
      status = 'success';
      target = 'review';
      unreported = true;
      summary = state.result?.text || state.lastText || `${Who} terminou sem resumo.`;
    } else if (/max_turns/.test(subtype)) {
      status = 'error';
      target = 'waiting_user';
      const limit = service.getCard(run.cardId).maxTurns ?? config.defaultMaxTurns;
      errorMd = `${Who} atingiu o limite de ${limit > 0 ? limit : (state.result?.numTurns ?? state.turns)} turnos sem terminar. Use "Tentar de novo" para continuar a mesma sessão, ou aumente o máximo de turnos do card.`;
    } else {
      status = 'error';
      target = 'waiting_user';
      const detail = state.result?.text || opts.stderr?.trim().split('\n').slice(-12).join('\n') || '';
      errorMd = `A execução falhou${subtype ? ` (${subtype})` : ''}${opts.exitCode != null ? `, código de saída ${opts.exitCode}` : ''}.${detail ? `\n\n${detail}` : ''}`;
      // An error that names the Google quota (D99); in automatic mode the reading after the run says how much is left (D100).
      if (runLane(row?.agent) === 'antigravity' && isQuotaError(detail)) {
        this.setAntigravityQuota({ at: nowIso(), message: detail.trim().split('\n').slice(-3).join(' ').slice(0, 300) });
        errorMd += '\n\nParece o limite de cota do Google: o cabeçalho mostra o aviso ao lado das execuções do Antigravity CLI.';
      }
    }
    // A run of any other agent stopped on its limit (D144): the alternative agent takes the next runs.
    const lane = runLane(row?.agent);
    if (status === 'error' && lane !== 'antigravity' && lane !== 'ollama' && isLimitError(state.result?.text || opts.stderr || '')) {
      const text = (state.result?.text || opts.stderr || '').trim();
      const usage = this.ctx.usage?.get();
      const fiveHourReset = usage?.fiveHour && usage.fiveHour.resetsAt * 1000 > Date.now() ? usage.fiveHour.resetsAt : null;
      const until = limitResetFrom(text) ?? (lane === 'claude' ? fiveHourReset : null);
      this.setLimitNote(lane, { at: nowIso(), message: text.split('\n').slice(-3).join(' ').slice(0, 300), until });
      if (config.agentFallback) errorMd = limitHint(errorMd, agentName(lane));
    }
    if (status === 'success') this.setLimitNote(lane, null);
    // A finished Antigravity run shows the quota is back.
    if (status === 'success' && runLane(row?.agent) === 'antigravity') this.setAntigravityQuota(null);
    // In automatic mode, what the run consumed is read now (the tracker keeps its minimum interval).
    if (runLane(row?.agent) === 'antigravity') this.maybeReadAgyQuota(true);

    if (state.result?.permissionDenials && status !== 'success') {
      errorMd = `${errorMd ?? ''}\n\n${state.result.permissionDenials} chamada(s) de ferramenta foram negadas por permissão.`.trim();
    }

    const endedAt = nowIso();
    db.prepare(
      `UPDATE executions SET status = ?, ended_at = ?, turns = ?, tokens_in = ?, tokens_out = ?,
         tokens_input = ?, tokens_cache_write = ?, tokens_cache_read = ?, usage_end_json = ?,
         usage_shared = ${USAGE_SHARED_SQL},
         claude_session_id = COALESCE(?, claude_session_id), summary_md = ?, error_md = ? WHERE id = ?`,
    ).run(
      status,
      endedAt,
      state.turns,
      state.tokensIn,
      state.tokensOut,
      state.tokenParts.input,
      state.tokenParts.cacheWrite,
      state.tokenParts.cacheRead,
      usageJson(this.ctx.usage?.get(), row?.agent ?? 'claude'),
      endedAt,
      state.sessionId,
      summary,
      errorMd,
      run.executionId,
    );
    if (state.sessionId) service.setRunFields(run.cardId, { claudeSessionId: state.sessionId });

    if (unreported && summary) {
      service.addComment(run.cardId, {
        author: 'claude',
        kind: 'run_summary',
        executionId: run.executionId,
        bodyMd: `${summary}\n\n_${Who} não reportou o fim explicitamente (não chamou card_submit_for_review); este é o texto final da execução._`,
      });
    }
    // The agent may have made the card's worktree itself (card #188): recorded before the card moves on.
    adoptWorktree(this.ctx, run.cardId);
    // A comment the user wrote during the run and the agent never saw sends the card back to the
    // queue, with the comment as the next prompt of the same session (D104). A stopped, failed or
    // split run keeps its target: "Tentar de novo" already carries the user's new comments (D94).
    let reason = `execução ${status}`;
    if (status !== 'cancelled' && status !== 'error' && status !== 'timeout' && outcome !== 'split') {
      const unseen = service.undeliveredComments(run.executionId);
      if (unseen.length) {
        service.markCommentsDelivered(run.cardId, run.executionId, unseen[unseen.length - 1].id, 'requeue', unseen.length);
        service.setNextPrompt(run.cardId, formatUserComments(unseen), 'midrun');
        service.addComment(run.cardId, {
          author: 'system',
          kind: 'comment',
          executionId: run.executionId,
          bodyMd: `${unseen.length === 1 ? 'Um comentário seu, escrito' : `${unseen.length} comentários seus, escritos`} durante a execução, não chegou a${who} antes do fim. O card voltou para "${STATUS_LABELS.ready}" e a próxima execução começa por ${unseen.length === 1 ? 'ele' : 'eles'}.`,
        });
        target = 'ready';
        reason = 'comentário durante a execução';
      }
    }
    service.recordEvent(run.cardId, 'execution_finished', { executionId: run.executionId, status }, 'system');
    service.moveCard(run.cardId, { status: target, reason }, 'system');
    bus.publish({ type: 'execution.finished', cardId: run.cardId, executionId: run.executionId, data: { status } });
    bus.publish({ type: 'runner.changed' });
    // Delivered: a card of the Board's own repo enters the publish queue (D42).
    if (target === 'review') this.ctx.publisher?.onDelivered(run.cardId);
  }

  /** Last quota error of an Antigravity run, shown in the header until a run of it succeeds (D99). */
  private setAntigravityQuota(note: AgentQuotaNote | null): void {
    const { service, bus } = this.ctx;
    if (!note && !service.getSetting<AgentQuotaNote | null>('antigravityQuota', null)) return;
    service.setSetting('antigravityQuota', note);
    bus.publish({ type: 'runner.changed' });
  }

  // ---------- housekeeping ----------

  private closeOrphan(executionId: number, cardId: number, status: ExecutionStatus, errorMd: string): void {
    const { db, service, bus } = this.ctx;
    db.prepare('UPDATE executions SET status = ?, ended_at = ?, error_md = ? WHERE id = ?').run(status, nowIso(), errorMd, executionId);
    service.recordEvent(cardId, 'execution_finished', { executionId, status }, 'system');
    const card = service.getCard(cardId);
    if (card.status === 'running') service.moveCard(cardId, { status: 'waiting_user', reason: 'execução interrompida' }, 'system');
    bus.publish({ type: 'execution.finished', cardId, executionId, data: { status } });
  }

  /**
   * At start: runs left as "running" by the previous Board. One whose process is still alive (and is
   * really its process, not a recycled pid) is followed again from the saved offset. One whose process
   * is gone ends from what the transcript holds: with the final `result` it finishes normally,
   * without it the card comes back to the user (D45).
   */
  recover(): void {
    const { db, service, bus } = this.ctx;
    const rows = db
      .prepare("SELECT id, card_id, agent, pid, spawned_at, transcript_path, stream_offset FROM executions WHERE status = 'running'")
      .all() as unknown as RunningRow[];
    const live = rows.filter((r) => r.pid && isAlive(r.pid));
    const starts = live.some((r) => r.spawned_at) ? processStartTimes(live.map((r) => r.pid!)) : new Map<number, number>();
    const followed = new Set<number>();
    for (const r of rows) {
      const alive = live.includes(r);
      const startedAt = r.pid ? starts.get(r.pid) : undefined;
      const ours = alive && !!r.spawned_at && startedAt != null && Math.abs(startedAt - Date.parse(r.spawned_at)) <= PID_MATCH_MS;
      const run: ActiveRun = { executionId: r.id, cardId: r.card_id, lane: runLane(r.agent), pid: r.pid, cancelled: false, timedOut: false, detached: false, timer: null };
      if (ours && r.transcript_path) {
        followed.add(r.card_id);
        this.active.set(r.card_id, run);
        // A run followed again after a restart counts for the automatic pace like one started here.
        this.updateMeter();
        this.track(run, this.reattach(run, r.transcript_path, r.stream_offset ?? 0, Date.parse(r.spawned_at!)));
        service.recordEvent(r.card_id, 'execution_reattached', { executionId: r.id, pid: r.pid }, 'system');
        bus.publish({ type: 'execution.progress', cardId: r.card_id, executionId: r.id, data: { line: 'O Board reiniciou; a execução continua.' } });
        continue;
      }
      const state = r.transcript_path ? replayState(r.transcript_path) : emptyState();
      if (state.result) {
        this.finish(run, state, { exitCode: null, stderr: r.transcript_path ? this.collectStderr(r.id, r.transcript_path) : '' });
        continue;
      }
      const why = !alive
        ? ''
        : r.spawned_at && startedAt != null
          ? ` O pid ${r.pid} agora é de outro processo.`
          : ` O processo ${r.pid} ainda parece vivo, mas não consegui confirmar que é desta execução; confira antes de tentar de novo.`;
      this.closeOrphan(
        r.id,
        r.card_id,
        'error',
        `O Board foi reiniciado e a execução terminou sem resultado.${why} A sessão do Claude Code continua salva: "Tentar de novo" retoma de onde parou.`,
      );
    }
    for (const c of service.listCards({ status: 'running' })) {
      if (!followed.has(c.id)) service.moveCard(c.id, { status: 'waiting_user', reason: 'execução interrompida' }, 'system');
    }
  }

  /** Follows a run started by an earlier Board until its process ends. */
  private async reattach(run: ActiveRun, transcriptPath: string, offset: number, spawnedAtMs: number): Promise<void> {
    const state = replayState(transcriptPath, offset);
    this.armTimeout(run, spawnedAtMs);
    if (!(await this.follow(run, state, transcriptPath, offset, () => !run.pid || !isAlive(run.pid)))) return;
    if (run.timer) clearTimeout(run.timer);
    this.finish(run, state, { exitCode: null, stderr: this.collectStderr(run.executionId, transcriptPath) });
  }

  private cleanupTranscripts(): void {
    const days = this.ctx.config.transcriptRetentionDays;
    if (!days || days <= 0) return;
    const cutoff = Date.now() - days * 86400000;
    for (const name of fs.existsSync(paths.transcripts()) ? fs.readdirSync(paths.transcripts()) : []) {
      const file = path.join(paths.transcripts(), name);
      try {
        if (fs.statSync(file).mtimeMs < cutoff) fs.rmSync(file);
      } catch {
        /* ignore files we cannot stat or remove */
      }
    }
  }
}

/** The line a limit error gets when the alternative agent is on (D144). */
function limitHint(errorMd: string | null, agent: string): string {
  return `${errorMd ?? ''}\n\nParece o limite de uso do ${agent}: com o agente alternativo ligado, as próximas execuções vão para ele até o limite renovar.`.trim();
}

/** A fixed limit from the settings: a whole number, or null for no ceiling ('unlimited'). */
function fixedLimit(setting: number | string): number | null {
  return setting === UNLIMITED_CONCURRENCY ? null : Math.max(0, Math.floor(Number(setting)) || 0);
}
