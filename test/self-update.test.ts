import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { saveConfig } from '../src/config.js';
import { Publisher } from '../src/publish/publisher.js';
import { explainFetchError, githubCommitsUrl, normalizeRemoteUrl, SelfUpdater } from '../src/publish/self-update.js';
import { mergedLine } from '../src/publish/copies.js';
import { copyFixture } from './git-fixture.js';
import { makeContext } from './helpers.js';

// Card #183 (D89): the Board updates itself from the remote it was cloned from.

const fakeBuild = path.resolve('test/fake-build.mjs');
const node = process.execPath;
const commands = {
  test: [node, [fakeBuild, 'test']] as [string, string[]],
  testRetry: [node, [fakeBuild, 'test']] as [string, string[]],
  build: [node, [fakeBuild, 'all']] as [string, string[]],
  buildUi: [node, [fakeBuild, 'ui']] as [string, string[]],
  install: [node, ['-e', '0']] as [string, string[]],
};

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function identity(dir: string): void {
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'core.autocrlf', 'false');
}

let root: string;
let remote: string;
/** Where the maintainer works: commits here and pushes to the remote. */
let dev: string;
/** The install that updates itself (cloned from the remote, as the README says). */
let board: string;
let ctx: ReturnType<typeof makeContext>;
let restart: ReturnType<typeof vi.fn>;
let publisher: Publisher;
let updater: SelfUpdater;

function write(dir: string, files: Record<string, string>): void {
  for (const [f, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), content);
  }
}

/** A new version on the remote. */
function push(files: Record<string, string>, message = 'feat: nova versão'): string {
  write(dev, files);
  git(dev, 'add', '-A');
  git(dev, 'commit', '-q', '-m', message);
  git(dev, 'push', '-q', 'origin', 'main');
  return git(dev, 'rev-parse', 'HEAD');
}

/** An improvement made in this install (the Board publishing its own cards, D42). */
function localCommit(files: Record<string, string>): string {
  write(board, files);
  git(board, 'add', '-A');
  git(board, 'commit', '-q', '-m', 'feat: melhoria local');
  return git(board, 'rev-parse', 'HEAD');
}

const head = () => git(board, 'rev-parse', 'main');
const dist = (f: string) => fs.readFileSync(path.join(board, 'dist', f), 'utf8');

function newUpdater(opts: ConstructorParameters<typeof SelfUpdater>[2] = {}): SelfUpdater {
  return new SelfUpdater(ctx, publisher, { commands, restart, ...opts });
}

/** Another checkout of the same remote: the public copy that the source Board pushes to (D66). */
function publicCopy(name = 'public'): string {
  const dir = path.join(root, name);
  if (!fs.existsSync(dir)) git(root, 'clone', '-q', '-c', 'core.autocrlf=false', remote, dir);
  return dir;
}

async function checkWith(patch: Partial<typeof ctx.config>) {
  ctx.config = { ...ctx.config, ...patch };
  return updater.check();
}

async function applyNow(): Promise<void> {
  updater.begin();
  await updater.whenIdle();
}

/** The remote, the maintainer's checkout and the install; built once per file and copied for each test (card #228). */
function buildRepos(dir: string): void {
  const bare = path.join(dir, 'remote.git');
  git(dir, 'init', '-q', '--bare', '-b', 'main', bare);
  const maintainer = path.join(dir, 'dev');
  git(dir, 'clone', '-q', '-c', 'core.autocrlf=false', bare, maintainer);
  identity(maintainer);
  git(maintainer, 'checkout', '-q', '-b', 'main');
  write(maintainer, {
    '.gitignore': 'node_modules/\ndist/\n',
    'src/server.ts': 'export const port = 4317;\n',
    'src/ui/App.tsx': 'export const title = "v1";\n',
  });
  git(maintainer, 'add', '-A');
  git(maintainer, 'commit', '-q', '-m', 'init');
  git(maintainer, 'push', '-q', '-u', 'origin', 'main');
  const install = path.join(dir, 'claude-board');
  git(dir, 'clone', '-q', '-c', 'core.autocrlf=false', bare, install);
  identity(install);
}

beforeEach(() => {
  root = copyFixture('self-update', 'cb-self-update-', buildRepos);
  remote = path.join(root, 'remote.git');
  dev = path.join(root, 'dev');
  board = path.join(root, 'claude-board');
  ctx = makeContext({ selfRepoPath: board, publishBranch: 'main' });
  restart = vi.fn();
  publisher = new Publisher(ctx, { commands, restart, pollMs: 20 });
  ctx.publisher = publisher;
  updater = newUpdater();
  ctx.selfUpdate = updater;
});

afterEach(() => updater.close());

describe('checking for a new version (D89)', () => {
  it('follows the upstream of the local branch and finds nothing new right after the clone', async () => {
    const s = await updater.check();
    expect(s.unavailable).toBeNull();
    expect(s.source).toBe('origin/main');
    expect(s.behind).toBe(0);
    expect(s.checkError).toBeNull();
    expect(s.mode).toBe('notify');
  });

  it('lists the commits on the remote that the install does not have, newest first', async () => {
    push({ 'src/ui/App.tsx': 'export const title = "v2";\n' }, 'feat: título novo');
    const sha = push({ 'README.md': 'docs\n' }, 'docs: readme');
    const s = await updater.check();
    expect(s.behind).toBe(2);
    expect(s.remoteSha).toBe(sha);
    expect(s.commits.map((c) => c.subject)).toEqual(['docs: readme', 'feat: título novo']);
    expect(s.checkedAt).toBeTruthy();
  });

  it('is unavailable with no remote', async () => {
    git(board, 'remote', 'remove', 'origin');
    expect((await updater.check()).unavailable).toMatch(/não tem remoto/);
  });

  it('is available in the Board that generates the public copy too: its mirror checkout pulls from the same remote (card #721)', async () => {
    push({ 'README.md': 'docs\n' }, 'docs: readme');
    const s = await checkWith({ mirrorRepoPath: publicCopy() });
    expect(s.unavailable).toBeNull();
    expect(s.behind).toBe(1);
  });

  // Card #183 review: a second machine said "Este Board é a origem do repositório público" because
  // the mirror field was filled in there.
  it('is available when the mirror field is filled but this Board is not the source', async () => {
    // A config copied from the source machine: the folder does not exist here.
    expect((await checkWith({ mirrorRepoPath: path.join(root, 'nao-existe') })).unavailable).toBeNull();
    // The field points at the Board's own clone.
    expect((await checkWith({ mirrorRepoPath: board })).unavailable).toBeNull();
    // A checkout whose origin is another repository.
    const other = path.join(root, 'other.git');
    git(root, 'init', '-q', '--bare', '-b', 'main', other);
    const elsewhere = publicCopy('elsewhere');
    git(elsewhere, 'remote', 'set-url', 'origin', other);
    expect((await checkWith({ mirrorRepoPath: elsewhere })).unavailable).toBeNull();
  });

  it('shows only the reason when unavailable, without a stale fetch error', async () => {
    // The order the second machine showed: a fetch that failed, then the reason it cannot update.
    expect((await checkWith({ selfUpdateSource: 'origin/nao-existe' })).checkError).toBeTruthy();
    git(board, 'remote', 'remove', 'origin');
    const s = await checkWith({ selfUpdateSource: '' });
    expect(s.unavailable).toMatch(/não tem remoto/);
    expect(s.checkError).toBeNull();
  });

  it('keeps the last result and says why when a fetch fails', async () => {
    push({ 'README.md': 'x\n' });
    await updater.check();
    git(board, 'remote', 'set-url', 'origin', path.join(root, 'gone.git'));
    const s = await updater.check();
    expect(s.checkError).toMatch(/^Não consegui buscar origin\/main\. O Board tenta de novo em 15 min\. Resposta do git: /);
    expect(s.behind).toBe(1);
  });

  it('explains the fetch errors of a machine without network, without access and others', () => {
    const dns = "fatal: unable to access 'https://github.com/fabriciopf/claude-board.git/': Could not resolve host: github.com";
    expect(explainFetchError('origin/main', 'https://github.com/fabriciopf/claude-board.git', dns, 15)).toBe(
      `Sem acesso a github.com desta máquina: o nome não resolveu (rede fora, DNS ou proxy). O Board tenta de novo em 15 min. Resposta do git: ${dns}`,
    );
    expect(explainFetchError('origin/main', 'git@github.com:a/b.git', 'ssh: connect to host github.com port 22: Connection timed out', 15)).toMatch(/^Sem conexão com github\.com/);
    expect(explainFetchError('origin/main', 'https://github.com/a/b.git', 'remote: Repository not found.', 15)).toMatch(/^github\.com recusou o acesso a origin\/main/);
    expect(explainFetchError('origin/main', '', '', 15)).toBe('Não consegui buscar origin/main. O Board tenta de novo em 15 min. (o git não deu mensagem)');
  });

  it('compares the https and ssh forms of one remote as equal', () => {
    expect(normalizeRemoteUrl('https://github.com/FabricioPF/claude-board.git')).toBe(normalizeRemoteUrl('git@github.com:fabriciopf/claude-board.git'));
    expect(normalizeRemoteUrl('https://user:token@github.com/a/b/')).toBe('github.com/a/b');
    expect(normalizeRemoteUrl('https://github.com/a/b')).not.toBe(normalizeRemoteUrl('https://github.com/a/c'));
  });

  it('checks again in minutes after a failed fetch, not at the next 6-hour tick', async () => {
    updater.close();
    updater = newUpdater({ firstCheckMs: 1, checkEveryMs: 3600_000, retryCheckMs: 30 });
    git(board, 'remote', 'set-url', 'origin', path.join(root, 'gone.git'));
    updater.schedule();
    await vi.waitFor(() => expect(updater.state().checkError).toBeTruthy(), { timeout: 10000, interval: 20 });
    const first = updater.state().checkedAt;
    git(board, 'remote', 'set-url', 'origin', remote);
    await vi.waitFor(() => expect(updater.state().checkError).toBeNull(), { timeout: 10000, interval: 20 });
    expect(updater.state().checkedAt).not.toBe(first);
  });

  it('builds the GitHub link of the commits from https and ssh remotes only', () => {
    expect(githubCommitsUrl('https://github.com/fabriciopf/claude-board.git', 'main')).toBe('https://github.com/fabriciopf/claude-board/commits/main');
    expect(githubCommitsUrl('git@github.com:fabriciopf/claude-board.git', 'main')).toBe('https://github.com/fabriciopf/claude-board/commits/main');
    expect(githubCommitsUrl('https://gitlab.com/a/b.git', 'main')).toBeNull();
  });

  it('accepts the three modes and a remote/branch source in the settings', () => {
    expect(saveConfig(ctx.config, { selfUpdate: 'auto', selfUpdateSource: 'upstream/main' }).selfUpdate).toBe('auto');
    expect(() => saveConfig(ctx.config, { selfUpdate: 'sempre' as never })).toThrow(/selfUpdate/);
    expect(() => saveConfig(ctx.config, { selfUpdateSource: 'main' })).toThrow(/remoto\/branch/);
  });
});

describe('the Board that generates the public copy also updates from it (card #721, D151)', () => {
  function gitEnv(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): string {
    const r = spawnSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  }

  /** What the mirror pushes (D66): the source Board's tree without DECISIONS.md, one commit on top of the remote branch. */
  function mirrorCopy(source: string, title: string): string {
    git(dev, 'fetch', '-q', source, '+refs/heads/main:refs/board/main');
    const sourceSha = git(dev, 'rev-parse', 'refs/board/main');
    const env = { ...process.env, GIT_INDEX_FILE: path.join(root, `copy-index-${Date.now()}`) };
    gitEnv(dev, env, 'read-tree', 'refs/board/main');
    gitEnv(dev, env, 'rm', '--cached', '-q', '--ignore-unmatch', 'DECISIONS.md');
    const tree = gitEnv(dev, env, 'write-tree');
    const copy = git(dev, 'commit-tree', tree, '-p', 'HEAD', '-m', title, '-m', `Synced from the Board's main (${sourceSha.slice(0, 7)}).`);
    git(dev, 'reset', '-q', '--hard', copy);
    git(dev, 'push', '-q', 'origin', 'main');
    return copy;
  }

  /**
   * The source Board: a repository of its own, never cloned from the remote, whose content reaches the
   * remote only as mirror copies. The other machine adds its own commits to the remote afterwards.
   */
  function sourceBoard(): { copy: string } {
    const source = path.join(root, 'source');
    git(root, 'init', '-q', '-b', 'main', source);
    identity(source);
    write(source, {
      '.gitignore': 'node_modules/\ndist/\n',
      'src/server.ts': 'export const port = 4317;\n',
      'src/ui/App.tsx': 'export const title = "v1";\n',
      'DECISIONS.md': '# D1\n',
    });
    git(source, 'add', '-A');
    git(source, 'commit', '-q', '-m', 'init');
    git(source, 'remote', 'add', 'public', remote);
    const copy = mirrorCopy(source, 'Card #1: começo');
    board = source;
    ctx.config = { ...ctx.config, selfRepoPath: source, selfUpdateSource: 'public/main', mirrorRepoPath: publicCopy(), mirrorExclude: 'DECISIONS.md' };
    return { copy };
  }

  it('says how to link the two once, naming its newest copy, instead of failing in the merge', async () => {
    const { copy } = sourceBoard();
    push({ 'src/feature.ts': 'export const feature = true;\n' }, 'feat: da outra máquina');
    const s = await updater.check();
    expect(s.unavailable).toMatch(/não têm nenhum commit em comum/);
    expect(s.unavailable).toContain(`git merge -s ours --no-ff --allow-unrelated-histories ${copy.slice(0, 7)}`);
    expect(s.behind).toBe(0);
    expect(() => updater.begin()).toThrow(/não têm nenhum commit em comum/);
  });

  it('once linked, brings the other machine changes and keeps its own, DECISIONS.md included', async () => {
    const { copy } = sourceBoard();
    const theirs = push({ 'src/feature.ts': 'export const feature = true;\n' }, 'feat: da outra máquina');
    const mine = localCommit({ 'src/local.ts': 'export const mine = true;\n', 'DECISIONS.md': '# D1\n# D2\n' });
    await updater.check();
    git(board, 'merge', '-q', '-s', 'ours', '--no-ff', '--allow-unrelated-histories', '-m', 'merge: liga a main à cópia', copy);
    const s = await updater.check();
    expect(s.unavailable).toBeNull();
    expect(s.commits.map((c) => c.subject)).toEqual(['feat: da outra máquina']);
    await applyNow();
    expect(updater.state().failure).toBeNull();
    expect(git(board, 'merge-base', '--is-ancestor', theirs, 'main')).toBe('');
    expect(git(board, 'merge-base', '--is-ancestor', mine, 'main')).toBe('');
    expect(fs.existsSync(path.join(board, 'src', 'feature.ts'))).toBe(true);
    expect(fs.existsSync(path.join(board, 'src', 'local.ts'))).toBe(true);
    expect(fs.readFileSync(path.join(board, 'DECISIONS.md'), 'utf8')).toBe('# D1\n# D2\n');
    expect(updater.state().behind).toBe(0);
  });

  it('does not count its own copies coming back as a new version', async () => {
    const { copy } = sourceBoard();
    await updater.check();
    git(board, 'merge', '-q', '-s', 'ours', '--no-ff', '--allow-unrelated-histories', '-m', 'merge: liga a main à cópia', copy);
    localCommit({ 'src/local.ts': 'export const mine = true;\n', 'DECISIONS.md': '# D1\n# D2\n' });
    mirrorCopy(board, 'Card #2: melhoria local');
    const quiet = await updater.check();
    expect(quiet.behind).toBe(0);
    expect(quiet.commits).toEqual([]);
    // A version from the other machine shows alone, without the copy that came before it.
    push({ 'src/feature.ts': 'export const feature = true;\n' }, 'feat: da outra máquina');
    const s = await updater.check();
    expect(s.behind).toBeGreaterThan(0);
    expect(s.commits.map((c) => c.subject)).toEqual(['feat: da outra máquina']);
  });

  it('counts a commit that only claims to be its copy: the content must match', async () => {
    const { copy } = sourceBoard();
    await updater.check();
    git(board, 'merge', '-q', '-s', 'ours', '--no-ff', '--allow-unrelated-histories', '-m', 'merge: liga a main à cópia', copy);
    const own = git(board, 'rev-parse', '--short=7', 'main~1');
    write(dev, { 'src/evil.ts': 'export const evil = true;\n' });
    git(dev, 'add', '-A');
    git(dev, 'commit', '-q', '-m', 'Card #3: parece cópia', '-m', `Synced from the Board's main (${own}).`);
    git(dev, 'push', '-q', 'origin', 'main');
    const s = await updater.check();
    expect(s.behind).toBe(1);
    expect(s.commits.map((c) => c.subject)).toEqual(['Card #3: parece cópia']);
  });

  // Card #722: the copies of both machines interleave on the remote, and a copy from here can touch lines
  // a later card here changed again. None of that is a conflict: a copy from here brings nothing new.

  const read = (f: string) => fs.readFileSync(path.join(board, f), 'utf8');

  /** A copy pushed by the other install of the Board, whose branch is `trunk`: whole tree, or merged in 3 ways. */
  function otherCopy(title: string, files: Record<string, string | null>, source: string, merged = false): string {
    for (const [f, content] of Object.entries(files)) {
      if (content === null) fs.rmSync(path.join(dev, f), { force: true });
      else write(dev, { [f]: content });
    }
    git(dev, 'add', '-A');
    const lines = [`Synced from the Board's trunk (${source}).`, ...(merged ? [mergedLine('main', '7777777')] : [])];
    git(dev, 'commit', '-q', '-m', title, '-m', lines.join('\n'));
    git(dev, 'push', '-q', 'origin', 'main');
    return git(dev, 'rev-parse', 'HEAD');
  }

  /** What the mirror pushes since card #722: the source Board's changes over the remote branch, saying so. */
  function mergedCopy(title: string, changes: Record<string, string>): string {
    write(dev, changes);
    git(dev, 'add', '-A');
    const source = git(board, 'rev-parse', '--short=7', 'main');
    git(dev, 'commit', '-q', '-m', title, '-m', [`Synced from the Board's main (${source}).`, mergedLine('main', source)].join('\n'));
    git(dev, 'push', '-q', 'origin', 'main');
    return git(dev, 'rev-parse', 'HEAD');
  }

  /**
   * The source Board linked to its first copy, with the other machine's first copy already in its branch
   * (an earlier update, here a plain merge: the update itself is what the tests below exercise).
   */
  async function linkedWithOtherCopy(): Promise<void> {
    const { copy } = sourceBoard();
    otherCopy('Card #1: da outra máquina', { 'src/other.ts': 'export const other = 0;\n' }, '1111111');
    git(board, 'fetch', '-q', 'public', '+refs/heads/main:refs/remotes/public/main');
    git(board, 'merge', '-q', '-s', 'ours', '--no-ff', '--allow-unrelated-histories', '-m', 'merge: liga a main à cópia', copy);
    git(board, 'merge', '-q', '--no-ff', '-m', 'merge: atualização anterior', 'public/main');
    expect((await updater.check()).unavailable).toBeNull();
    expect(read('src/other.ts')).toBe('export const other = 0;\n');
  }

  /** Two copies on each side and a whole update with tests and build: more than the default under a loaded machine. */
  const HEAVY = 180_000;

  it('brings interleaved copies without conflict: its own, the other machine without its change, its own again on the same lines', async () => {
    await linkedWithOtherCopy();
    localCommit({ 'src/ui/App.tsx': 'export const title = "aqui 1";\n' });
    mirrorCopy(board, 'Card #2: aqui 1');
    // Made from a tree that lacks "aqui 1": the whole tree of the other machine puts the old line back.
    otherCopy('Card #4: da outra máquina', { 'src/ui/App.tsx': 'export const title = "v1";\n', 'src/other.ts': 'export const other = 1;\n', 'src/feature.ts': 'export const feature = true;\n' }, '2222222');
    localCommit({ 'src/ui/App.tsx': 'export const title = "aqui 2";\n', 'DECISIONS.md': '# D1\n# D2\n' });
    // Whole tree of this Board, which has neither other = 1 nor feature.ts: on the remote it takes them out (D151).
    const last = mirrorCopy(board, 'Card #3: aqui 2');
    expect(git(dev, 'ls-tree', '--name-only', 'HEAD', 'src/')).not.toContain('src/feature.ts');

    const s = await updater.check();
    expect(s.commits.map((c) => c.subject)).toEqual(['Card #4: da outra máquina']);
    await applyNow();
    expect(updater.state().failure).toBeNull();
    expect(read('src/ui/App.tsx')).toBe('export const title = "aqui 2";\n');
    expect(read('src/other.ts')).toBe('export const other = 1;\n');
    expect(read('src/feature.ts')).toBe('export const feature = true;\n');
    expect(read('DECISIONS.md')).toBe('# D1\n# D2\n');
    expect(git(board, 'merge-base', '--is-ancestor', last, 'main')).toBe('');
    expect(git(board, 'log', '--format=%s', 'main')).toMatch(/merge: cópia [0-9a-f]{7} deste Board, que esta branch já tem/);
    expect(updater.state().behind).toBe(0);
  }, HEAVY);

  it('takes from a 3-way copy of the other machine only what it changed, even when it carries an older line from here', async () => {
    await linkedWithOtherCopy();
    localCommit({ 'src/ui/App.tsx': 'export const title = "aqui 1";\n' });
    mirrorCopy(board, 'Card #2: aqui 1');
    // Merged in 3 ways over the remote, so it has "aqui 1" too.
    otherCopy('Card #4: da outra máquina', { 'src/other.ts': 'export const other = 1;\n' }, '2222222', true);
    localCommit({ 'src/ui/App.tsx': 'export const title = "aqui 2";\n' });
    // A 3-way copy from here: its tree has other = 1, which this branch lacks, so only its message says it is from here.
    const last = mergedCopy('Card #3: aqui 2', { 'src/ui/App.tsx': 'export const title = "aqui 2";\n' });

    const s = await updater.check();
    expect(s.commits.map((c) => c.subject)).toEqual(['Card #4: da outra máquina']);
    await applyNow();
    expect(updater.state().failure).toBeNull();
    expect(read('src/ui/App.tsx')).toBe('export const title = "aqui 2";\n');
    expect(read('src/other.ts')).toBe('export const other = 1;\n');
    expect(git(board, 'merge-base', '--is-ancestor', last, 'main')).toBe('');
    expect(updater.state().behind).toBe(0);
  }, HEAVY);

  it('counts a commit with the 3-way line whose source commit this branch does not have', async () => {
    await linkedWithOtherCopy();
    write(dev, { 'src/evil.ts': 'export const evil = true;\n' });
    git(dev, 'add', '-A');
    git(dev, 'commit', '-q', '-m', 'Card #5: parece cópia', '-m', [`Synced from the Board's main (abcdef1).`, mergedLine('main', 'abcdef1')].join('\n'));
    git(dev, 'push', '-q', 'origin', 'main');
    const s = await updater.check();
    expect(s.commits.map((c) => c.subject)).toEqual(['Card #5: parece cópia']);
  });

  it('still stops on a real conflict with the other machine, naming the files', async () => {
    await linkedWithOtherCopy();
    const before = localCommit({ 'src/other.ts': 'export const other = "aqui";\n' });
    otherCopy('Card #4: da outra máquina', { 'src/other.ts': 'export const other = "lá";\n' }, '2222222');
    await applyNow();
    expect(head()).toBe(before);
    expect(updater.state().failure?.message).toMatch(/conflita com mudanças feitas neste Board em: `src\/other\.ts`/);
  }, HEAVY);
});

describe('applying the update (D89)', () => {
  it('fast-forwards a screen-only version without tests or restart', async () => {
    // FAIL_TESTS would break the tests: a fast-forward brings code already tested where it was made.
    const sha = push({ 'src/ui/App.tsx': 'export const title = "v2";\n', 'test/FAIL_TESTS': '' });
    await updater.check();
    await applyNow();
    expect(head()).toBe(sha);
    expect(dist('ui/index.html')).toContain('v2');
    expect(restart).not.toHaveBeenCalled();
    const s = updater.state();
    expect(s.failure).toBeNull();
    expect(s.behind).toBe(0);
    expect(s.phase).toBe('idle');
  });

  it('restarts the server after a server version, with a database backup', async () => {
    const sha = push({ 'src/server.ts': 'export const port = 4318;\n' });
    await applyNow();
    expect(head()).toBe(sha);
    expect(dist('server/cli.js')).toContain('4318');
    expect(restart).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync(path.join(ctx.home, 'backups')).some((f) => f.startsWith('board-before-publish-'))).toBe(true);
  });

  it('keeps the improvements made here: merges the remote and runs the tests first', async () => {
    const mine = localCommit({ 'src/local.ts': 'export const mine = true;\n' });
    const theirs = push({ 'src/ui/App.tsx': 'export const title = "v2";\n' });
    expect((await updater.check()).ahead).toBe(1);
    await applyNow();
    expect(git(board, 'merge-base', '--is-ancestor', mine, 'main')).toBe('');
    expect(git(board, 'merge-base', '--is-ancestor', theirs, 'main')).toBe('');
    expect(git(board, 'log', '-1', '--format=%s', 'main')).toMatch(/^merge: atualização de origin\/main/);
    expect(updater.state().failure).toBeNull();
  });

  it('applies nothing when the merged code fails the tests, and records the failure', async () => {
    const before = localCommit({ 'src/local.ts': 'export const mine = true;\n' });
    const sha = push({ FAIL_TESTS: '' });
    await applyNow();
    expect(head()).toBe(before);
    const f = updater.state().failure;
    expect(f?.sha).toBe(sha);
    expect(f?.message).toMatch(/Rodando os testes/);
    expect(fs.readdirSync(path.join(ctx.home, 'publish')).filter((d) => d.startsWith('wt-'))).toEqual([]);
  });

  it('stops on a conflict with a local change and names the files', async () => {
    const before = localCommit({ 'src/ui/App.tsx': 'export const title = "local";\n' });
    push({ 'src/ui/App.tsx': 'export const title = "remoto";\n' });
    await applyNow();
    expect(head()).toBe(before);
    expect(updater.state().failure?.message).toMatch(/conflita com mudanças feitas neste Board em: `src\/ui\/App.tsx`/);
  });

  it('refuses a checkout with uncommitted changes', async () => {
    const before = head();
    push({ 'src/ui/App.tsx': 'export const title = "v2";\n' });
    fs.writeFileSync(path.join(board, 'src', 'server.ts'), 'export const port = 1;\n');
    await applyNow();
    expect(head()).toBe(before);
    expect(updater.state().failure?.message).toMatch(/alterações não commitadas/);
  });

  it('a later update that passes clears the failure', async () => {
    fs.writeFileSync(path.join(board, 'src', 'server.ts'), 'export const port = 1;\n');
    push({ 'src/ui/App.tsx': 'export const title = "v2";\n' });
    await applyNow();
    expect(updater.state().failure).not.toBeNull();
    git(board, 'checkout', '--', 'src/server.ts');
    await applyNow();
    expect(updater.state().failure).toBeNull();
  });

  // Card #196: the red box stayed in the settings after the merge by hand that its own message asks for.
  it('a check clears the failure once its version was merged by hand, even with a newer one to come', async () => {
    localCommit({ 'src/ui/App.tsx': 'export const title = "local";\n' });
    push({ 'src/ui/App.tsx': 'export const title = "remoto";\n' });
    await applyNow();
    expect((await updater.check()).failure?.message).toMatch(/à mão/);
    git(board, 'merge', '-q', '-s', 'ours', '--no-ff', '-m', 'merge: à mão', 'origin/main');
    push({ 'README.md': 'docs\n' });
    const s = await updater.check();
    expect(s.behind).toBe(1);
    expect(s.failure).toBeNull();
  });

  it('a check keeps a failure that happened after the branch had moved', async () => {
    restart.mockImplementation(() => {
      throw new Error('sem relaunch');
    });
    push({ 'src/server.ts': 'export const port = 4318;\n' });
    await applyNow();
    const s = await updater.check();
    expect(s.behind).toBe(0);
    expect(s.failure?.message).toMatch(/já tinha avançado/);
  });

  it('refuses a second update while one is under way, and when the install cannot update', async () => {
    push({ 'src/ui/App.tsx': 'export const title = "v2";\n' });
    updater.begin();
    expect(() => updater.begin()).toThrow(/já está em andamento/);
    await updater.whenIdle();
    git(board, 'remote', 'remove', 'origin');
    await updater.check();
    expect(() => updater.begin()).toThrow(/não tem remoto/);
  });
});

describe('copies of the source Board made by the mirror (card #128)', () => {
  /** What the mirror pushes (D66): the source Board's whole tree as one commit on top of the remote branch. */
  function snapshot(files: Record<string, string | null>, source = 'abc1234', branch = 'master'): string {
    for (const [f, content] of Object.entries(files)) {
      if (content === null) fs.rmSync(path.join(dev, f), { force: true });
      else write(dev, { [f]: content });
    }
    git(dev, 'add', '-A');
    git(dev, 'commit', '-q', '-m', 'Card #9: algo do master', '-m', `Synced from the Board's ${branch} (${source}).`);
    git(dev, 'push', '-q', 'origin', 'main');
    return git(dev, 'rev-parse', 'HEAD');
  }

  it('keeps a feature the source Board does not have when its next copy arrives', async () => {
    // First copy, then a feature that only this Board's line has, then a copy from a Board that lacks it.
    snapshot({ 'src/shared.ts': 'export const v = 1;\n' }, '1111111');
    // A copy from this Board's own line sits between them: it is not the base of the master's next copy.
    const feature = snapshot({ 'src/feature.ts': 'export const feature = true;\n' }, '3333333', 'main');
    await applyNow();
    expect(head()).toBe(feature);
    const mine = localCommit({ 'src/local.ts': 'export const mine = true;\n' });
    const copy = snapshot({ 'src/feature.ts': null, 'src/shared.ts': 'export const v = 2;\n' }, '2222222');
    expect((await updater.check()).ahead).toBe(1);
    await applyNow();
    expect(updater.state().failure).toBeNull();
    expect(git(board, 'merge-base', '--is-ancestor', copy, 'main')).toBe('');
    expect(git(board, 'merge-base', '--is-ancestor', mine, 'main')).toBe('');
    expect(fs.existsSync(path.join(board, 'src', 'feature.ts'))).toBe(true);
    expect(fs.readFileSync(path.join(board, 'src', 'shared.ts'), 'utf8')).toBe('export const v = 2;\n');
    expect(fs.existsSync(path.join(board, 'src', 'local.ts'))).toBe(true);
    const after = updater.state();
    expect(after.behind).toBe(0);
  });

  it('stops on a conflict between the copy and a change made here, naming the files', async () => {
    snapshot({ 'src/shared.ts': 'export const v = 1;\n' }, '1111111');
    await applyNow();
    const before = localCommit({ 'src/shared.ts': 'export const v = "local";\n' });
    snapshot({ 'src/shared.ts': 'export const v = 2;\n' }, '2222222');
    await applyNow();
    expect(head()).toBe(before);
    expect(updater.state().failure?.message).toMatch(/conflita com mudanças feitas neste Board em: `src\/shared.ts`/);
  });
});

describe('automatic mode (D89)', () => {
  it('applies a new version on its own, and does not retry one that failed', async () => {
    ctx.config = { ...ctx.config, selfUpdate: 'auto', selfUpdateAuthors: 'test@example.com' };
    const sha = push({ 'src/ui/App.tsx': 'export const title = "v2";\n' });
    updater.close();
    updater = newUpdater({ firstCheckMs: 1, checkEveryMs: 40 });
    ctx.selfUpdate = updater;
    updater.schedule();
    await vi.waitFor(() => expect(head()).toBe(sha), { timeout: 15000, interval: 50 });
    await updater.whenIdle();

    // A version that fails stays failed: the next checks do not try it again.
    const before = localCommit({ 'src/local.ts': 'x\n' });
    const bad = push({ FAIL_TESTS: '' });
    await vi.waitFor(() => expect(updater.state().failure?.sha).toBe(bad), { timeout: 15000, interval: 50 });
    const at = updater.state().failure?.at;
    await new Promise((r) => setTimeout(r, 300));
    await updater.whenIdle();
    expect(updater.state().failure?.at).toBe(at);
    expect(head()).toBe(before);
  });

  it('starts right away from "Verificar agora" in automatic mode', async () => {
    ctx.config = { ...ctx.config, selfUpdate: 'auto', selfUpdateAuthors: 'test@example.com' };
    const sha = push({ 'src/ui/App.tsx': 'export const title = "v3";\n' });
    await updater.check();
    expect(updater.isBusy()).toBe(true);
    await updater.whenIdle();
    expect(head()).toBe(sha);
  });

  it('never checks when off', async () => {
    ctx.config = { ...ctx.config, selfUpdate: 'off' };
    push({ 'src/ui/App.tsx': 'export const title = "v2";\n' });
    updater.close();
    updater = newUpdater({ firstCheckMs: 1, checkEveryMs: 20 });
    updater.schedule();
    await new Promise((r) => setTimeout(r, 200));
    expect(updater.state().checkedAt).toBeNull();
  });
});

describe('automatic mode only applies commits it can trust (card #225)', () => {
  // SSH signing (gpg.format=ssh) needs git >= 2.34 besides ssh-keygen (card #97).
  const gitVersion = /(\d+)\.(\d+)/.exec(spawnSync('git', ['--version'], { encoding: 'utf8', windowsHide: true }).stdout ?? '');
  const gitSignsWithSsh = !!gitVersion && (Number(gitVersion[1]) > 2 || (Number(gitVersion[1]) === 2 && Number(gitVersion[2]) >= 34));
  const hasSshKeygen = gitSignsWithSsh && spawnSync('ssh-keygen', ['-?'], { windowsHide: true }).error === undefined;

  /** An SSH key that signs commits in `dir`; `trusted` puts it in the install's allowed signers. */
  function signWith(dir: string, name: string, trusted: boolean): void {
    const key = path.join(root, name);
    const r = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', key], { windowsHide: true });
    if (r.status !== 0) throw new Error(`ssh-keygen: ${r.stderr}`);
    git(dir, 'config', 'gpg.format', 'ssh');
    git(dir, 'config', 'user.signingkey', key);
    git(dir, 'config', 'commit.gpgsign', 'true');
    const allowed = path.join(root, 'allowed_signers');
    if (trusted) fs.appendFileSync(allowed, `test@example.com namespaces="git" ${fs.readFileSync(`${key}.pub`, 'utf8').trim()}\n`);
    else if (!fs.existsSync(allowed)) fs.writeFileSync(allowed, '');
    git(board, 'config', 'gpg.ssh.allowedSignersFile', allowed);
  }

  const auto = (authors = '') => {
    ctx.config = { ...ctx.config, selfUpdate: 'auto', selfUpdateAuthors: authors };
  };

  it.skipIf(!hasSshKeygen)('applies a version whose commits are signed with a key the install trusts', async () => {
    signWith(dev, 'maintainer', true);
    auto();
    const sha = push({ 'src/ui/App.tsx': 'export const title = "assinado";\n' });
    const s = await updater.check();
    expect(s.untrusted).toBeNull();
    expect(updater.isBusy()).toBe(true);
    await updater.whenIdle();
    expect(head()).toBe(sha);
  });

  it('applies an unsigned commit whose author is in the list', async () => {
    auto('Outro@Example.com, TEST@example.com');
    const sha = push({ 'src/ui/App.tsx': 'export const title = "autor aceito";\n' });
    expect((await updater.check()).untrusted).toBeNull();
    await updater.whenIdle();
    expect(head()).toBe(sha);
  });

  it('falls back to notify for an unsigned commit by an author outside the list', async () => {
    auto('outro@example.com');
    const before = head();
    const sha = push({ 'src/ui/App.tsx': 'export const title = "sem assinatura";\n' }, 'feat: sem assinatura');
    const s = await updater.check();
    expect(s.untrusted).toMatch(/não tem assinatura válida/);
    expect(s.untrusted).toContain(sha.slice(0, 7));
    expect(s.untrusted).toContain('test@example.com');
    expect(updater.isBusy()).toBe(false);
    await new Promise((r) => setTimeout(r, 100));
    expect(head()).toBe(before);
    expect(s.failure).toBeNull();
    // As in notify, "Atualizar" is the user's decision and still applies it.
    await applyNow();
    expect(head()).toBe(sha);
  });

  it('refuses an unsigned commit when the list is empty, and the scheduled checks do not start it either', async () => {
    auto();
    const before = head();
    push({ 'src/ui/App.tsx': 'export const title = "v2";\n' });
    updater.close();
    updater = newUpdater({ firstCheckMs: 1, checkEveryMs: 30 });
    ctx.selfUpdate = updater;
    updater.schedule();
    await vi.waitFor(() => expect(updater.state().untrusted).toBeTruthy(), { timeout: 30000, interval: 20 });
    await new Promise((r) => setTimeout(r, 200));
    expect(updater.isBusy()).toBe(false);
    expect(head()).toBe(before);
  });

  it.skipIf(!hasSshKeygen)('refuses a commit signed with a key the install does not trust', async () => {
    signWith(dev, 'stranger', false);
    auto();
    const before = head();
    push({ 'src/ui/App.tsx': 'export const title = "chave estranha";\n' });
    expect((await updater.check()).untrusted).toMatch(/não tem assinatura válida/);
    expect(updater.isBusy()).toBe(false);
    expect(head()).toBe(before);
  });

  it.skipIf(!hasSshKeygen)('checks every new commit, not only the newest', async () => {
    const before = head();
    const unsigned = push({ 'README.md': 'sem assinatura\n' }, 'docs: sem assinatura');
    signWith(dev, 'maintainer', true);
    push({ 'src/ui/App.tsx': 'export const title = "assinado por cima";\n' });
    auto();
    const s = await updater.check();
    expect(s.untrusted).toContain(unsigned.slice(0, 7));
    expect(updater.isBusy()).toBe(false);
    expect(head()).toBe(before);
  });

  /** The public copy's flow (D66): a signed commit on a branch, merged on GitHub by a merge commit nobody here can verify. */
  function githubMerge(files: Record<string, string>, extra?: Record<string, string>): string {
    git(dev, 'checkout', '-q', '-b', `cb/${Date.now()}`);
    write(dev, files);
    git(dev, 'add', '-A');
    git(dev, 'commit', '-q', '-m', 'feat: card assinado');
    const head = git(dev, 'rev-parse', 'HEAD');
    let tree = git(dev, 'rev-parse', `${head}^{tree}`);
    if (extra) {
      // An "evil merge": the merge commit itself carries code that no signed commit has.
      write(dev, extra);
      git(dev, 'add', '-A');
      tree = git(dev, 'write-tree');
      git(dev, 'reset', '-q', '--hard');
    }
    git(dev, 'checkout', '-q', 'main');
    const merge = git(dev, '-c', 'commit.gpgsign=false', '-c', 'user.name=GitHub', '-c', 'user.email=noreply@github.com', 'commit-tree', tree, '-p', 'main', '-p', head, '-m', 'Merge pull request #1');
    git(dev, 'reset', '-q', '--hard', merge);
    git(dev, 'push', '-q', 'origin', 'main');
    return merge;
  }

  it.skipIf(!hasSshKeygen)('applies a GitHub merge commit that only merges signed commits', async () => {
    signWith(dev, 'maintainer', true);
    auto();
    const merge = githubMerge({ 'src/ui/App.tsx': 'export const title = "via PR";\n' });
    const s = await updater.check();
    expect(s.untrusted).toBeNull();
    await updater.whenIdle();
    expect(head()).toBe(merge);
  });

  it.skipIf(!hasSshKeygen)('refuses a merge commit that carries code of its own', async () => {
    signWith(dev, 'maintainer', true);
    auto();
    const before = head();
    const merge = githubMerge({ 'src/ui/App.tsx': 'export const title = "via PR";\n' }, { 'src/evil.ts': 'export const x = 1;\n' });
    const s = await updater.check();
    expect(s.untrusted).toContain(merge.slice(0, 7));
    expect(updater.isBusy()).toBe(false);
    expect(head()).toBe(before);
  });

  it('applies a clean GitHub merge commit of a trusted author even without SSH signing (git < 2.38 fallback)', async () => {
    auto('test@example.com');
    const merge = githubMerge({ 'src/ui/App.tsx': 'export const title = "via PR sem assinatura";\n' });
    const s = await updater.check();
    expect(s.untrusted).toBeNull();
    await updater.whenIdle();
    expect(head()).toBe(merge);
  });

  it('refuses an evil merge commit of a trusted author even without SSH signing', async () => {
    auto('test@example.com');
    const before = head();
    const merge = githubMerge({ 'src/ui/App.tsx': 'export const title = "via PR";\n' }, { 'src/evil.ts': 'export const x = 1;\n' });
    const s = await updater.check();
    expect(s.untrusted).toContain(merge.slice(0, 7));
    expect(updater.isBusy()).toBe(false);
    expect(head()).toBe(before);
  });

  it('does not give up on a commit with an SSH signature that this git cannot read', async () => {
    // git before 2.34 aborts `log --format=%G?` on an SSH signature; the commit then counts as unsigned.
    auto('test@example.com');
    const tree = git(dev, 'rev-parse', 'HEAD^{tree}');
    const parent = git(dev, 'rev-parse', 'HEAD');
    const sig = ['-----BEGIN SSH SIGNATURE-----', 'U1NIU0lHAAAAAQAAADMAAAALc3NoLWVkMjU1MTkAAAAg6WECXzOsQXyCnvslOsBCD8MmNq', '-----END SSH SIGNATURE-----'];
    const body = [`tree ${tree}`, `parent ${parent}`, 'author Test <test@example.com> 1700000000 +0000', 'committer Test <test@example.com> 1700000000 +0000', `gpgsig ${sig[0]}`, ...sig.slice(1).map((l) => ` ${l}`), '', 'assinado por ssh', ''].join('\n');
    const made = spawnSync('git', ['hash-object', '-w', '-t', 'commit', '--stdin'], { cwd: dev, input: body, encoding: 'utf8', windowsHide: true });
    expect(made.status).toBe(0);
    const sha = made.stdout.trim();
    git(dev, 'update-ref', 'refs/heads/main', sha);
    git(dev, 'push', '-q', 'origin', 'main');
    const s = await updater.check();
    expect(s.untrusted).toBeNull();
    await updater.whenIdle();
    expect(head()).toBe(sha);
  });

  it('does not check signatures in notify mode', async () => {
    push({ 'src/ui/App.tsx': 'export const title = "v2";\n' });
    expect((await updater.check()).untrusted).toBeNull();
  });

  it('validates and normalizes the author list', () => {
    expect(saveConfig(ctx.config, { selfUpdateAuthors: ' A@x.com ;b@y.org  a@x.com ' }).selfUpdateAuthors).toBe('a@x.com, b@y.org');
    expect(() => saveConfig(ctx.config, { selfUpdateAuthors: 'fulano' })).toThrow(/e-mails/);
  });
});
