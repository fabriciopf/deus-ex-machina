import type { ChildProcess } from 'node:child_process';
import spawn from 'cross-spawn';
import { boardHome, type Config } from '../config.js';
import type { AppContext } from '../context.js';
import { boardEnvVars } from '../shared/brand.js';

/** What one read of a connector gives: whether its tool is in the session, and the data (null = failed read). */
export interface ConnectorReading<T> {
  hasTool: boolean;
  data: T | null;
}

/** A source read through a claude.ai connector of Claude Code by a small `claude -p` session (D146). */
export interface ConnectorSpec<T> {
  /** Bus event published when the state changes. */
  event: string;
  /** Tool names allowed besides ToolSearch. */
  allowedTools: string[];
  maxTurns: number;
  /** Minutes between reads from the config; 0 = off. */
  minutes(config: Config): number;
  prompt(now: Date): string;
  /** Reads the stream-json lines. `hasTool` must work on the init line alone. */
  read(lines: string[]): ConnectorReading<T>;
  /** Data while unavailable. */
  empty: T;
}

export type ConnectorState<T> = T & {
  /** false = no connector in Claude Code (or no read yet): the UI shows nothing. */
  available: boolean;
  /** Last successful read, ISO. */
  checkedAt: string | null;
};

const TICK_MS = 60_000;
/** After a read without the connector, or a failed one, try again sooner than the interval. */
const RETRY_MINUTES = 5;
/**
 * Reads in a row without the tool before a working notice goes away. Claude Code sometimes starts without
 * any claude.ai connector (measured 2026-11-19), so one such read does not mean the connector was removed.
 */
export const MISSES_TO_HIDE = 3;
const TIMEOUT_MS = 3 * 60_000;

/**
 * Whether an init event shows the connector: its tool is listed, or its MCP server is still connecting
 * ("pending"; measured 2026-11-25: the Slack connector came up pending, without its tools in the list, and
 * the call later worked). A session is only cut short when neither is true.
 */
export function initShowsTool(ev: any, toolRe: RegExp, serverRe: RegExp): boolean {
  if (ev?.type !== 'system' || ev.subtype !== 'init') return false;
  const listed = Array.isArray(ev.tools) && ev.tools.some((t: unknown) => typeof t === 'string' && toolRe.test(t));
  const pending = Array.isArray(ev.mcp_servers) && ev.mcp_servers.some((s: any) => typeof s?.name === 'string' && serverRe.test(s.name) && s.status === 'pending');
  return listed || pending;
}

/** The JSON text of a tool result block, or null. */
export function toolResultText(c: any): string {
  return typeof c?.content === 'string' ? c.content : Array.isArray(c?.content) ? c.content.map((p: any) => p?.text ?? '').join('') : '';
}

/** Keeps the last good reading of one connector, refreshed on an interval (same mechanics as the agenda, D62). */
export class ConnectorWatcher<T extends object> {
  private state: ConnectorState<T>;
  private lastAttempt = 0;
  private waitMinutes = 0;
  private misses = 0;
  private timer: NodeJS.Timeout | null = null;
  private child: ChildProcess | null = null;

  constructor(
    private ctx: AppContext,
    private spec: ConnectorSpec<T>,
    private firstDelayMs = 15_000,
  ) {
    this.state = { ...spec.empty, available: false, checkedAt: null };
  }

  get(): ConnectorState<T> {
    return this.state;
  }

  start(): void {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    setTimeout(() => void this.tick(), this.firstDelayMs).unref();
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.child?.kill();
  }

  private async tick(): Promise<void> {
    const minutes = this.spec.minutes(this.ctx.config);
    if (!minutes || this.child) return;
    if (Date.now() - this.lastAttempt < Math.min(minutes, this.waitMinutes || minutes) * 60_000) return;
    await this.refresh();
  }

  /** One read. Never throws: a failure keeps the last good data, or nothing. */
  async refresh(): Promise<ConnectorState<T>> {
    this.lastAttempt = Date.now();
    let reading: ConnectorReading<T> | null;
    try {
      reading = await this.run();
    } catch {
      reading = null;
    }
    const before = JSON.stringify(this.state);
    if (reading && !reading.hasTool) {
      this.misses++;
      if (!this.state.available || this.misses >= MISSES_TO_HIDE) this.state = { ...this.spec.empty, available: false, checkedAt: new Date().toISOString() };
    } else if (reading && reading.data !== null) {
      this.misses = 0;
      this.state = { ...reading.data, available: true, checkedAt: new Date().toISOString() };
    }
    this.waitMinutes = reading?.data ? 0 : RETRY_MINUTES;
    if (JSON.stringify(this.state) !== before) this.ctx.bus.publish({ type: this.spec.event });
    return this.state;
  }

  private run(): Promise<ConnectorReading<T>> {
    const { config } = this.ctx;
    const args = [
      ...config.claudeArgsPrefix,
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--model',
      config.classificationModel,
      '--max-turns',
      String(this.spec.maxTurns),
      // Only ToolSearch: the MCP tools stay deferred. No --safe-mode nor --strict-mcp-config: both hide the connectors.
      '--tools',
      'ToolSearch',
      '--allowedTools',
      ['ToolSearch', ...this.spec.allowedTools].join(','),
      '--permission-mode',
      'dontAsk',
      '--no-session-persistence',
      '--disable-slash-commands',
    ];
    const env: NodeJS.ProcessEnv = { ...process.env, ...boardEnvVars({ INTERNAL: '1' }) };
    delete env.CLAUDECODE;
    delete env.DEXM_EXECUTION_ID;
    delete env.CLAUDE_BOARD_EXECUTION_ID;
    return new Promise((resolve, reject) => {
      // The Board's home has no CLAUDE.md: the session does not load the workspace's.
      const child = spawn(config.claudeBin, args, { cwd: boardHome(), env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      this.child = child;
      const lines: string[] = [];
      let buf = '';
      let sawInit = false;
      const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
      child.stdout?.on('data', (d) => {
        buf += d;
        let i: number;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          lines.push(line);
          try {
            const ev = JSON.parse(line);
            if (ev.type === 'rate_limit_event') this.ctx.usage?.update(ev.rate_limit_info);
            if (!sawInit && ev.type === 'system' && ev.subtype === 'init') {
              sawInit = true;
              if (!this.spec.read([line]).hasTool) child.kill();
            }
          } catch {
            // Partial or non-JSON line.
          }
        }
      });
      child.stderr?.on('data', () => undefined);
      child.on('error', (e) => {
        clearTimeout(timer);
        this.child = null;
        reject(e);
      });
      child.on('close', () => {
        clearTimeout(timer);
        this.child = null;
        if (buf.trim()) lines.push(buf);
        if (!sawInit) return reject(new Error('Claude Code não respondeu.'));
        resolve(this.spec.read(lines));
      });
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(this.spec.prompt(new Date()));
    });
  }
}
