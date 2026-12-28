import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isAlive, killTree, spawnTree } from '../runner/process.js';

/** How much of a script's output is kept for a comment or a tool reply. */
export const OUTPUT_TAIL = 6000;

export interface ScriptResult {
  ok: boolean;
  /** Exit code; null when killed (timeout) or when it could not start. */
  code: number | null;
  timedOut: boolean;
  /** The end of stdout + stderr, interleaved as they arrived. */
  output: string;
  ms: number;
}

export interface ScriptRun {
  pid: number | null;
  done: Promise<ScriptResult>;
}

export interface ScriptOptions {
  cwd: string;
  env: Record<string, string>;
  /** Stops the script (and everything it started) after this long. */
  timeoutMs?: number;
  /** Every byte of output is also appended here. */
  logFile?: string;
}

const tail = (s: string, n = OUTPUT_TAIL) => (s.length > n ? `…${s.slice(-n)}` : s);

/** A `sh.exe` in one of the folders of the PATH, the way Windows looks a bare `sh` up. */
function shOnPath(env: NodeJS.ProcessEnv): boolean {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH');
  const dirs = (key ? env[key] ?? '' : '').split(path.delimiter).filter(Boolean);
  return dirs.some((dir) => fs.existsSync(path.join(dir, 'sh.exe')));
}

/**
 * The shell of the contract commands, for `win32` (card #721). Git for Windows only puts its `cmd/`
 * folder on the PATH, so a Board started from PowerShell had no `sh` and every command failed with
 * `spawn sh ENOENT`. A `sh.exe` on the PATH wins (Git Bash, MSYS2, Cygwin); else the one shipped with
 * Git, found from `git --exec-path` (<root>/mingw64/libexec/git-core): its `bin/sh.exe` puts `/usr/bin`
 * on the PATH, so `ls`, `cp` and `tr` work in the scripts. Exported for the tests.
 */
export function resolveWindowsShell(env: NodeJS.ProcessEnv = process.env): string {
  if (shOnPath(env)) return 'sh';
  const r = spawnSync('git', ['--exec-path'], { encoding: 'utf8', windowsHide: true, env });
  const execPath = r.status === 0 ? (r.stdout ?? '').trim() : '';
  if (execPath) {
    const root = path.resolve(execPath, '..', '..', '..');
    for (const rel of ['bin/sh.exe', 'usr/bin/sh.exe']) {
      const candidate = path.join(root, rel);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return 'sh';
}

let shellCache: string | null = null;
/** `sh`, or on Windows the shell found by resolveWindowsShell (looked up once per process). */
export function contractShell(): string {
  if (process.platform !== 'win32') return 'sh';
  shellCache ??= resolveWindowsShell();
  return shellCache;
}

/**
 * Runs one contract command with `sh -c`, in its own process group so a timeout or a newer preview can
 * stop the whole tree. Never rejects: a script that cannot start is a failed result.
 */
export function startScript(command: string, opts: ScriptOptions): ScriptRun {
  const started = Date.now();
  let output = '';
  let log: fs.WriteStream | null = null;
  if (opts.logFile) log = fs.createWriteStream(opts.logFile, { flags: 'w' });
  let child;
  try {
    child = spawnTree(contractShell(), ['-c', command], { cwd: opts.cwd, env: { ...process.env, ...opts.env } });
  } catch (err) {
    log?.end();
    return { pid: null, done: Promise.resolve({ ok: false, code: null, timedOut: false, output: (err as Error).message, ms: 0 }) };
  }
  child.stdin?.end();
  const take = (chunk: Buffer) => {
    const s = chunk.toString('utf8');
    output = tail(output + s, OUTPUT_TAIL * 4);
    log?.write(chunk);
  };
  child.stdout?.on('data', take);
  child.stderr?.on('data', take);
  let timedOut = false;
  const pid = child.pid ?? null;
  const timer =
    opts.timeoutMs && pid
      ? setTimeout(() => {
          timedOut = true;
          void killTree(pid);
        }, opts.timeoutMs)
      : null;
  timer?.unref?.();
  const done = new Promise<ScriptResult>((resolve) => {
    let settled = false;
    const finish = (code: number | null, extra = '') => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      log?.end();
      if (extra) output += extra;
      resolve({ ok: code === 0 && !timedOut, code: timedOut ? null : code, timedOut, output: tail(output.trimEnd()), ms: Date.now() - started });
    };
    child.on('error', (err) => finish(null, `\n${err.message}`));
    child.on('close', (code) => finish(code));
  });
  return { pid, done };
}

export const runScript = (command: string, opts: ScriptOptions): Promise<ScriptResult> => startScript(command, opts).done;

export async function stopScript(pid: number | null): Promise<void> {
  if (pid && isAlive(pid)) await killTree(pid);
}

/** A result as markdown for a comment or a tool reply. */
export function describeResult(label: string, r: ScriptResult): string {
  const secs = Math.round(r.ms / 1000);
  const head = r.ok
    ? `${label} passou (${secs}s).`
    : r.timedOut
      ? `${label} estourou o tempo e foi interrompido (${secs}s).`
      : `${label} falhou${r.code === null ? '' : ` (código ${r.code})`} em ${secs}s.`;
  if (!r.output) return head;
  return `${head}\n\n\`\`\`\n${r.output.replace(/```/g, "``'")}\n\`\`\``;
}
