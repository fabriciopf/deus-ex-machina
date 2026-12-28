import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { listWorktrees } from '../src/project/lifecycle.js';
import { contractShell, resolveWindowsShell, runScript } from '../src/project/scripts.js';
import { untrustedReason } from '../src/publish/self-update.js';
import { tempDir } from './helpers.js';

// Card #721: the code of the other install (cards #121, #122 and #225 there) reached this Windows
// machine through the first update, and three spots assumed Linux or macOS.

const isWindows = process.platform === 'win32';

const git = (cwd: string, ...a: string[]) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

function repoWithCommit(): string {
  const repo = tempDir('dexm-port-');
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'first');
  return repo;
}

const pathKey = (env: NodeJS.ProcessEnv) => Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';

describe('contract commands find a shell on Windows', () => {
  it.skipIf(!isWindows)('falls back to the sh.exe of Git for Windows when the PATH has none', () => {
    const key = pathKey(process.env);
    const dirs = (process.env[key] ?? '').split(path.delimiter).filter((d) => d && !fs.existsSync(path.join(d, 'sh.exe')));
    const shell = resolveWindowsShell({ ...process.env, [key]: dirs.join(path.delimiter) });
    expect(shell).toMatch(/sh\.exe$/i);
    expect(fs.existsSync(shell)).toBe(true);
  });

  it.skipIf(!isWindows)('keeps a sh.exe that is on the PATH', () => {
    const dir = tempDir('dexm-sh-');
    fs.writeFileSync(path.join(dir, 'sh.exe'), '');
    const key = pathKey(process.env);
    expect(resolveWindowsShell({ ...process.env, [key]: `${dir}${path.delimiter}${process.env[key] ?? ''}` })).toBe('sh');
  });

  it('runs a POSIX contract command with the shell it picked', async () => {
    const cwd = tempDir('dexm-sh-run-');
    const r = await runScript('mkdir -p build/dexm && echo "$CARD_ID" | tr 7 9 > build/dexm/id && cat build/dexm/id', { cwd, env: { CARD_ID: '7' } });
    expect(r.ok).toBe(true);
    expect(r.output).toBe('9');
    if (!isWindows) expect(contractShell()).toBe('sh');
  });
});

describe('worktree paths from git', () => {
  it('come in the form path.resolve gives (git writes C:/… on Windows)', () => {
    const repo = repoWithCommit();
    const wt = path.join(tempDir('dexm-port-wt-'), 'card-1');
    git(repo, 'worktree', 'add', '-q', '-b', 'cb/1-x', wt);
    const list = listWorktrees(repo);
    expect(list.map((w) => w.path)).toEqual([path.resolve(repo), path.resolve(wt)]);
    expect(list[1].branch).toBe('cb/1-x');
  });
});

describe('signature check of the automatic update', () => {
  /** A commit with an SSH signature git cannot verify here (no allowed signers file). */
  function sshSignedCommit(repo: string, email: string): string {
    const tree = git(repo, 'rev-parse', 'HEAD^{tree}');
    const parent = git(repo, 'rev-parse', 'HEAD');
    const sig = ['-----BEGIN SSH SIGNATURE-----', 'U1NIU0lHAAAAAQAAADMAAAALc3NoLWVkMjU1MTkAAAAg6WECXzOsQXyCnvslOsBCD8MmNq', '-----END SSH SIGNATURE-----'];
    const body = [`tree ${tree}`, `parent ${parent}`, `author Test <${email}> 1700000000 +0000`, `committer Test <${email}> 1700000000 +0000`, `gpgsig ${sig[0]}`, ...sig.slice(1).map((l) => ` ${l}`), '', 'assinado por ssh', ''].join('\n');
    const made = spawnSync('git', ['hash-object', '-w', '-t', 'commit', '--stdin'], { cwd: repo, input: body, encoding: 'utf8', windowsHide: true });
    if (made.status !== 0) throw new Error(made.stderr);
    return made.stdout.trim();
  }

  it('reads the commit lines only, not the error git writes about the signature', () => {
    const repo = repoWithCommit();
    const parent = git(repo, 'rev-parse', 'HEAD');
    const sha = sshSignedCommit(repo, 'test@example.com');
    expect(untrustedReason(repo, `${parent}..${sha}`, ['test@example.com'])).toBeNull();
    const reason = untrustedReason(repo, `${parent}..${sha}`, ['outro@example.com']);
    expect(reason).toContain(`o commit ${sha.slice(0, 7)} ("assinado por ssh", de test@example.com)`);
  });

  it('waits for the user when the log has no commit line it can read', () => {
    const repo = repoWithCommit();
    expect(untrustedReason(repo, 'HEAD..HEAD', [])).toMatch(/^não consegui conferir as assinaturas de HEAD\.\.HEAD/);
  });
});
