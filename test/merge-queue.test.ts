import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { configForApp } from '../src/config.js';
import { ProjectLifecycle } from '../src/project/lifecycle.js';
import { defaultExec, MergeQueue, parseChecks, type Exec } from '../src/project/merge-queue.js';
import { useHandoff } from '../src/runner/handoff.js';
import { buildUserPrompt } from '../src/runner/prompt.js';
import { pushRules } from '../src/runner/push-guard.js';
import { buildApp } from '../src/server/app.js';
import { infoOf } from '../src/service/merge-store.js';
import type { Card } from '../src/shared/domain.js';
import { makeContext, tempDir } from './helpers.js';

// Card #122: the merge queue on approval. A bare "origin" and a fake `gh` stand in for GitHub: the
// fake opens, lists and merges PRs against the real bare repository, so each card's check really
// runs on top of what the previous card merged.

const git = (cwd: string, ...a: string[]) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const exists = (cwd: string, ref: string) => spawnSync('git', ['rev-parse', '--verify', '--quiet', ref], { cwd, encoding: 'utf8' }).status === 0;

const CONTRACT = `setup: sh scripts/setup.sh
check: sh scripts/check.sh
ship: sh scripts/ship.sh
teardown: sh scripts/teardown.sh
`;

function scripts(out: string): Record<string, string> {
  return {
    'scripts/setup.sh': 'true\n',
    // Leaves the files it saw, and goes red only when two cards' files are together (an integration break).
    'scripts/check.sh': `ls "$WORKTREE" | tr '\\n' ' ' > "${out}/check-$CARD_ID"\nif [ -f ONLY_A ] && [ -f ONLY_B ]; then echo "teste de integração falhou" >&2; exit 3; fi\necho ok\n`,
    'scripts/ship.sh': `if [ -f "${out}/SHIP_FAIL" ]; then echo "deploy quebrou" >&2; exit 4; fi\nls "$WORKTREE" | tr '\\n' ' ' > "${out}/ship-$CARD_ID"\n`,
    'scripts/teardown.sh': `echo "$CARD_ID" >> "${out}/teardown"\n`,
  };
}

/** The pieces of GitHub the queue talks to, kept in memory and backed by the fixture's bare repository. */
class FakeGithub {
  prs: { n: number; slug: string; head: string; base: string; state: 'OPEN' | 'MERGED'; isDraft: boolean }[] = [];
  /** Every gh call, in order, as "slug: command". */
  calls: string[] = [];
  origins = new Map<string, string>();
  /** CI by head branch; the default is green. */
  ci = new Map<string, 'pass' | 'fail' | 'none' | 'slow'>();
  checkCalls = new Map<string, number>();
  gates = new Map<string, Promise<void>>();
  private count = 0;

  exec: Exec = async (cmd, args, cwd, opts) => {
    if (cmd !== 'gh') return defaultExec(cmd, args, cwd, opts);
    const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined) as string;
    const slug = flag('--repo');
    const sub = `${args[0]} ${args[1]}`;
    this.calls.push(`${slug}: ${sub}${args[0] === 'pr' && flag('--head') ? ` ${flag('--head')}` : ''}${sub === 'pr merge' ? ` ${args[2]}` : ''}`);
    const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
    const prOf = (url: string) => this.prs.find((p) => url.endsWith(`/pull/${p.n}`) && p.slug === slug);
    switch (sub) {
      case 'pr list': {
        const list = this.prs.filter((p) => p.slug === slug && p.head === flag('--head')).reverse();
        return ok(JSON.stringify(list.map((p) => ({ url: `https://github.com/${slug}/pull/${p.n}`, state: p.state, isDraft: p.isDraft }))));
      }
      case 'pr create': {
        const pr = { n: ++this.count, slug, head: flag('--head'), base: flag('--base'), state: 'OPEN' as const, isDraft: false };
        this.prs.push(pr);
        return ok(`https://github.com/${slug}/pull/${pr.n}\n`);
      }
      case 'pr ready': {
        const pr = prOf(args[2]);
        if (pr) pr.isDraft = false;
        return ok();
      }
      case 'pr checks': {
        const pr = prOf(args[2])!;
        const n = (this.checkCalls.get(pr.head) ?? 0) + 1;
        this.checkCalls.set(pr.head, n);
        await this.gates.get(pr.head);
        const mode = this.ci.get(pr.head) ?? 'pass';
        const line = (name: string, bucket: string) => ({ name, bucket, state: bucket.toUpperCase(), link: `https://github.com/${slug}/actions/runs/77/job/${name === 'build' ? 5 : 6}` });
        if (mode === 'none') return { code: 1, stdout: '', stderr: `no checks reported on the '${pr.head}' branch` };
        if (mode === 'fail') return { code: 1, stdout: JSON.stringify([line('build', 'fail'), line('lint', 'pass')]), stderr: '' };
        if (mode === 'slow' && n < 3) return { code: 8, stdout: JSON.stringify([line('build', 'pending'), line('lint', 'pass')]), stderr: '' };
        return ok(JSON.stringify([line('build', 'pass'), line('lint', 'pass')]));
      }
      case 'run view':
        return ok('FAIL: suite X\nexpected 1 but got 2\n');
      case 'pr merge': {
        const pr = prOf(args[2]);
        const origin = this.origins.get(slug);
        if (!pr || !origin) return { code: 1, stdout: '', stderr: 'no such pull request' };
        const tmp = tempDir('dexm-gh-');
        git(tmp, 'clone', '-q', origin, '.');
        const head = git(tmp, 'rev-parse', `origin/${pr.head}`);
        if (head !== flag('--match-head-commit')) return { code: 1, stdout: '', stderr: 'head branch was modified' };
        if (!args.includes('--merge')) return { code: 1, stdout: '', stderr: 'only merge commits here' };
        git(tmp, 'checkout', '-q', pr.base);
        git(tmp, 'merge', '--no-ff', '-q', '-m', `Merge pull request #${pr.n} from acme/${pr.head}`, `origin/${pr.head}`);
        git(tmp, 'push', '-q', 'origin', pr.base);
        pr.state = 'MERGED';
        return ok();
      }
    }
    return { code: 1, stdout: '', stderr: `fake gh: ${args.join(' ')}` };
  };
}

interface Fixture {
  origin: string;
  repo: string;
  out: string;
  slug: string;
  appId: number;
}

let seq = 0;
const ctx = makeContext();
ctx.config.defaultBaseBranch = 'main';
const fake = new FakeGithub();
const project = new ProjectLifecycle(ctx);
ctx.project = project;
const nudges: number[] = [];
ctx.runner = { nudge: () => nudges.push(Date.now()), stop: async () => false, isPaused: () => false, setPaused: () => undefined };
const queue = new MergeQueue(ctx, { exec: fake.exec, ciPollMs: 15, ciGraceMs: 120, ciTimeoutMs: 8000, mergeRetryMs: 5 });
ctx.mergeQueue = queue;

/** A bare origin and a clone whose main has the contract; the origin answers to a GitHub URL. */
function fixture(opts: { autoMerge?: boolean } = {}): Fixture {
  const n = ++seq;
  const origin = tempDir('dexm-origin-');
  git(origin, 'init', '-q', '--bare', '-b', 'main');
  const repo = tempDir('dexm-repo-');
  git(repo, 'clone', '-q', origin, '.');
  git(repo, 'checkout', '-q', '-b', 'main');
  const out = tempDir('dexm-out-');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'build/\n');
  fs.mkdirSync(path.join(repo, '.dexm'));
  fs.writeFileSync(path.join(repo, '.dexm', 'project.yml'), CONTRACT);
  for (const [rel, body] of Object.entries(scripts(out))) {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), body);
  }
  fs.writeFileSync(path.join(repo, 'a.txt'), 'oi\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  git(repo, 'push', '-q', '-u', 'origin', 'main');
  const slug = `acme/app${n}`;
  git(repo, 'remote', 'set-url', 'origin', `https://github.com/${slug}.git`);
  git(repo, 'config', `url.${origin}.insteadOf`, `https://github.com/${slug}.git`);
  fake.origins.set(slug, origin);
  const app = ctx.service.createApp({ name: `Projeto ${n}`, path: repo, autoMerge: opts.autoMerge ?? true });
  return { origin, repo, out, slug, appId: app.id };
}

/** A card in review with its own worktree and one commit that adds `files` (or rewrites a.txt). */
async function reviewCard(f: Fixture, files: Record<string, string>, base?: Card): Promise<Card> {
  const card = ctx.service.createCard({ title: 'Feature', descriptionMd: '', status: 'review', repoPath: f.repo, appId: f.appId, labelIds: [], repositoryIds: [], baseCardId: base?.id ?? null } as any, 'user', 'manual');
  const branch = `cb/${card.id}-x`;
  const wt = path.join(tempDir('dexm-wt-'), `repo-cb-${card.id}`);
  // A card that depends on another starts from that card's branch (card #124).
  git(f.repo, 'worktree', 'add', '-q', '--no-track', '-b', branch, wt, base?.branch ?? 'origin/main');
  ctx.service.setRunFields(card.id, { worktreePath: wt, branch });
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(wt, name), body);
  if (Object.keys(files).length) {
    git(wt, 'add', '.');
    git(wt, 'commit', '-q', '-m', `feature ${card.id}`);
  }
  ctx.service.addComment(card.id, { author: 'claude', bodyMd: `Resumo da entrega do card ${card.id}`, kind: 'run_summary' });
  return ctx.service.getCard(card.id);
}

const comments = (id: number) => ctx.service.getCardDetail(id).comments.map((c) => c.bodyMd).join('\n---\n');
const status = (id: number) => ctx.service.getCard(id).status;

// Card #721: on Windows every git and sh call costs ~100 ms, and in the whole suite (half the cores,
// the other integration files running alongside) two cards merged in a row took longer than 30 s;
// the file alone passed. The waits get 100 s and the describes that merge get 150 s per test.
const MERGE_TEST_TIMEOUT = 150_000;

async function until(fn: () => boolean, ms = 100_000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 25));
  }
}

let app: FastifyInstance;
let url: string;

beforeAll(async () => {
  project.start();
  // As the CLI does: resumes the queue and listens for cards that finish (card #124).
  queue.start();
  app = await buildApp(ctx, { serveUi: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  url = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
});

afterAll(async () => {
  queue.close();
  project.close();
  await app.close();
});

describe('per-project settings', () => {
  it('a project starts with the queue off and follows the settings for push policy and protected branches', () => {
    const p = ctx.service.createApp({ name: 'Padrão' });
    expect(p).toMatchObject({ autoMerge: false, prPolicy: null, protectedBranches: '' });
  });

  it('saves autoMerge, prPolicy and protectedBranches, and refuses a policy that does not exist', () => {
    const p = ctx.service.createApp({ name: 'Configurado' });
    const next = ctx.service.updateApp(p.id, { autoMerge: true, prPolicy: 'open_pr', protectedBranches: 'main, release*' });
    expect(next).toMatchObject({ autoMerge: true, prPolicy: 'open_pr', protectedBranches: 'main, release*' });
    expect(() => ctx.service.updateApp(p.id, { prPolicy: 'tudo' })).toThrow(/Política de PR inválida/);
    expect(ctx.service.updateApp(p.id, { prPolicy: '', protectedBranches: '' })).toMatchObject({ autoMerge: true, prPolicy: null, protectedBranches: '' });
  });

  it('the project policy replaces the settings for its cards only, in the rules the push lock reads', () => {
    const global = { ...ctx.config, prPolicy: 'none' as const, protectedBranches: 'main, master' };
    const p = ctx.service.updateApp(ctx.service.createApp({ name: 'Com política' }).id, { prPolicy: 'open_pr', protectedBranches: 'main, staging*' });
    const eff = configForApp(global, p);
    expect(pushRules(1, eff)).toMatchObject({ policy: 'open_pr', protectedBranches: ['main', 'staging*'] });
    expect(pushRules(1, configForApp(global, null))).toMatchObject({ policy: 'none', protectedBranches: ['main', 'master'] });
    // A project with nothing set follows the settings.
    expect(configForApp(global, ctx.service.createApp({ name: 'Sem política' }))).toBe(global);
  });

  it('PATCH /api/apps/:id carries the three fields', async () => {
    const p = ctx.service.createApp({ name: 'Via API' });
    const r = await fetch(`${url}/api/apps/${p.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ autoMerge: true, prPolicy: 'push_branch', protectedBranches: 'main' }) });
    expect(await r.json()).toMatchObject({ autoMerge: true, prPolicy: 'push_branch', protectedBranches: 'main' });
  });
});

describe('merge queue on approval (card #122)', { timeout: MERGE_TEST_TIMEOUT }, () => {
  it('two cards approved in a row merge one after the other, each tested on top of the previous', async () => {
    const f = fixture();
    const a = await reviewCard(f, { 'fA.txt': 'a\n' });
    const b = await reviewCard(f, { 'fB.txt': 'b\n' });
    fake.ci.set(a.branch!, 'slow');

    queue.approve(a.id);
    queue.approve(b.id);
    // Right after the approvals: A is being merged, B waits behind it; both stay in review.
    expect(ctx.service.getCard(a.id).mergeQueue).toMatchObject({ state: 'running', position: 1, total: 2 });
    expect(ctx.service.getCard(b.id).mergeQueue).toMatchObject({ state: 'queued', position: 2, total: 2 });
    expect(status(a.id)).toBe('review');
    expect(status(b.id)).toBe('review');

    await until(() => status(a.id) === 'done' && status(b.id) === 'done');

    // The history of the base: A's merge commit, then B's, each from its own PR.
    git(f.repo, 'fetch', '-q', 'origin');
    const merges = git(f.repo, 'log', '--first-parent', '--format=%s', 'origin/main').split('\n');
    expect(merges.slice(0, 2)).toEqual([expect.stringMatching(/Merge pull request #2 from acme\/cb\/\d+-x/), expect.stringMatching(/Merge pull request #1 from acme\/cb\/\d+-x/)]);
    expect(git(f.repo, 'show', 'origin/main:fA.txt')).toBe('a');
    expect(git(f.repo, 'show', 'origin/main:fB.txt')).toBe('b');

    // B's check ran with A's files already in its tree; A's check never saw B's.
    expect(fs.readFileSync(path.join(f.out, `check-${b.id}`), 'utf8')).toContain('fA.txt');
    expect(fs.readFileSync(path.join(f.out, `check-${a.id}`), 'utf8')).not.toContain('fB.txt');
    // ... and `ship` ran on what was merged: B's tree holds A's file too.
    expect(fs.readFileSync(path.join(f.out, `ship-${b.id}`), 'utf8')).toContain('fA.txt');

    // One card at a time: B's PR was opened only after A's was merged.
    const order = fake.calls.filter((c) => c.startsWith(f.slug));
    expect(order.indexOf(`${f.slug}: pr merge https://github.com/${f.slug}/pull/1`)).toBeGreaterThan(-1);
    expect(order.indexOf(`${f.slug}: pr merge https://github.com/${f.slug}/pull/1`)).toBeLessThan(order.indexOf(`${f.slug}: pr create ${b.branch}`));
    // The CI of A was waited on (pending twice, then green).
    expect(fake.checkCalls.get(a.branch!)).toBeGreaterThanOrEqual(3);

    // teardown, worktree and branch clean-up of card #121, and the PR on the card.
    expect(fs.readFileSync(path.join(f.out, 'teardown'), 'utf8').trim().split('\n').sort()).toEqual([String(a.id), String(b.id)].sort());
    for (const c of [a, b]) {
      const done = ctx.service.getCard(c.id);
      expect(done.mergeQueue).toBeNull();
      expect(fs.existsSync(c.worktreePath!)).toBe(false);
      expect(exists(f.repo, `refs/heads/${c.branch}`)).toBe(false);
      expect(done.links.some((l) => l.kind === 'pr')).toBe(true);
    }
    expect(comments(b.id)).toMatch(/Fila de merge concluída/);
    expect(ctx.service.getCardDetail(a.id).events.some((e) => e.type === 'merge_done')).toBe(true);
  });

  it('a branch with a pack over 1 MB is pushed in one piece, not in chunks the server refuses (card #213)', async () => {
    const f = fixture();
    // In a process of its own: some of the queue's git calls are synchronous and would block a server here.
    const server = spawn(process.execPath, [path.join(import.meta.dirname, 'git-http-server.mjs'), f.origin], { stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      const base = await new Promise<string>((resolve, reject) => {
        server.stdout.once('data', (d) => resolve(String(d).trim()));
        server.once('exit', (code) => reject(new Error(`git-http-server: exit ${code}`)));
      });
      const github = `https://github.com/${f.slug}.git`;
      git(f.repo, 'config', '--unset', `url.${f.origin}.insteadOf`);
      git(f.repo, 'config', `url.${base}.insteadOf`, github);
      const a = await reviewCard(f, { 'fA.txt': 'a\n' });
      // Random bytes do not compress: the pack is as large as the file.
      fs.writeFileSync(path.join(a.worktreePath!, 'icone.png'), randomBytes(3 * 1024 * 1024));
      git(a.worktreePath!, 'add', '.');
      git(a.worktreePath!, 'commit', '-q', '-m', 'icone');

      // The server refuses what git does by default, with the error of the card.
      const plain = spawnSync('git', ['push', 'origin', `HEAD:refs/heads/cb/${a.id}-direto`], { cwd: a.worktreePath!, encoding: 'utf8' });
      expect(plain.status).not.toBe(0);
      expect(plain.stderr).toMatch(/HTTP 400/);

      queue.approve(a.id);
      await until(() => status(a.id) === 'done' || /Fila de merge parada/.test(comments(a.id)));
      expect(comments(a.id)).not.toMatch(/Fila de merge parada/);
      expect(git(f.origin, 'cat-file', '-s', 'main:icone.png')).toBe(String(3 * 1024 * 1024));
    } finally {
      server.kill();
    }
  });

  it('a project without autoMerge approves as before: straight to "Concluída", no PR', async () => {
    const f = fixture({ autoMerge: false });
    const a = await reviewCard(f, { 'fA.txt': 'a\n' });
    const done = queue.approve(a.id);
    expect(done.status).toBe('done');
    expect(done.mergeQueue).toBeNull();
    expect(fake.calls.filter((c) => c.startsWith(f.slug))).toEqual([]);
  });

  it('a card with the queue on but no worktree is approved without merge, saying why', async () => {
    const f = fixture();
    const card = ctx.service.createCard({ title: 'Só pesquisa', descriptionMd: '', status: 'review', appId: f.appId, labelIds: [], repositoryIds: [] } as any, 'user', 'manual');
    expect(queue.approve(card.id).status).toBe('done');
    expect(comments(card.id)).toMatch(/fila de merge, mas ela não rodou: o card não tem worktree/);
  });

  it('a conflict with the base sends the card back to the agent with the task and the git output', async () => {
    const f = fixture();
    const a = await reviewCard(f, { 'a.txt': 'versão A\n' });
    const b = await reviewCard(f, { 'a.txt': 'versão B\n' });
    queue.approve(a.id);
    queue.approve(b.id);
    await until(() => status(a.id) === 'done' && status(b.id) === 'ready');

    const back = ctx.service.getCard(b.id);
    expect(back.nextPromptKind).toBe('merge');
    expect(back.nextPrompt).toMatch(/Resolver conflito com a main/);
    expect(back.nextPrompt).toMatch(/a\.txt/);
    expect(back.mergeQueue).toBeNull();
    expect(ctx.service.getCardDetail(b.id).checklist.map((i) => i.text)).toContain('Resolver conflito com a main');
    expect(comments(b.id)).toMatch(/Fila de merge: o merge de `origin\/main` na branch deu conflito em `a\.txt`/);
    expect(comments(b.id)).toMatch(/CONFLICT/);
    expect(nudges.length).toBeGreaterThan(0);
    // What the agent reads when the runner takes the card back: the task, the git output, how to deliver again.
    const input = { config: ctx.config, detail: ctx.service.getCardDetail(b.id), apps: ctx.service.listApps(true), labels: ctx.service.listLabels(), cwd: back.worktreePath!, branch: back.branch };
    const prompt = buildUserPrompt('merge', input, back.nextPrompt);
    expect(prompt).toMatch(/Tarefa: \*\*Resolver conflito com a main\*\*/);
    expect(prompt).toMatch(/git merge origin\/main/);
    expect(prompt).toMatch(/card_submit_for_review/);
    expect(useHandoff('merge', { resumeMode: null }, ctx.config)).toBe(true);
    // The merge was aborted: the worktree is clean, nothing was pushed, no PR was opened for B.
    expect(git(back.worktreePath!, 'status', '--porcelain')).toBe('');
    expect(exists(f.repo, `refs/remotes/origin/${b.branch}`)).toBe(false);
    expect(fake.calls.some((c) => c === `${f.slug}: pr create ${b.branch}`)).toBe(false);
  });

  it('a check that goes red on top of the base sends the card back, without opening a PR', async () => {
    const f = fixture();
    const a = await reviewCard(f, { ONLY_A: '' });
    const b = await reviewCard(f, { ONLY_B: '' });
    queue.approve(a.id);
    queue.approve(b.id);
    await until(() => status(a.id) === 'done' && status(b.id) === 'ready');

    const back = ctx.service.getCard(b.id);
    expect(back.nextPromptKind).toBe('merge');
    expect(back.nextPrompt).toMatch(/Corrigir o check depois de atualizar com a main/);
    expect(back.nextPrompt).toMatch(/teste de integração falhou/);
    expect(comments(b.id)).toMatch(/o check do projeto falhou com a branch atualizada com `origin\/main`/);
    // The branch already carries the merge with the base: the agent starts from there.
    expect(git(back.worktreePath!, 'merge-base', '--is-ancestor', 'origin/main', 'HEAD')).toBe('');
    expect(exists(f.repo, `refs/remotes/origin/${b.branch}`)).toBe(false);
    expect(fake.calls.some((c) => c === `${f.slug}: pr create ${b.branch}`)).toBe(false);
  });

  it('a red CI sends the card back with the failing checks and their log, and the queue goes on', async () => {
    const f = fixture();
    const a = await reviewCard(f, { 'fA.txt': 'a\n' });
    const b = await reviewCard(f, { 'fB.txt': 'b\n' });
    fake.ci.set(a.branch!, 'fail');
    queue.approve(a.id);
    queue.approve(b.id);
    await until(() => status(a.id) === 'ready' && status(b.id) === 'done');

    const back = ctx.service.getCard(a.id);
    expect(back.nextPromptKind).toBe('merge');
    expect(back.nextPrompt).toMatch(/Corrigir o CI do PR/);
    expect(back.nextPrompt).toMatch(/build: https:\/\/github\.com\/.+\/actions\/runs\/77/);
    expect(back.nextPrompt).toMatch(/FAIL: suite X/);
    expect(ctx.service.getCardDetail(a.id).checklist.map((i) => i.text)).toContain('Corrigir o CI do PR');
    // A's PR exists but was never merged; B, behind it, was merged on its own.
    expect(fake.prs.find((p) => p.head === a.branch)?.state).toBe('OPEN');
    expect(fake.calls.some((c) => c.includes('pr merge') && c.endsWith(`/pull/${fake.prs.find((p) => p.head === a.branch)!.n}`))).toBe(false);
    git(f.repo, 'fetch', '-q', 'origin');
    expect(exists(f.repo, 'refs/remotes/origin/main')).toBe(true);
    expect(git(f.repo, 'ls-tree', '--name-only', 'origin/main')).not.toContain('fA.txt');
    expect(git(f.repo, 'ls-tree', '--name-only', 'origin/main')).toContain('fB.txt');
  });

  it('a PR with no checks at all counts as a repository without CI once the grace time passes', async () => {
    const f = fixture();
    const a = await reviewCard(f, { 'fA.txt': 'a\n' });
    fake.ci.set(a.branch!, 'none');
    queue.approve(a.id);
    await until(() => status(a.id) === 'done');
    expect(comments(a.id)).toMatch(/O PR não tem checks de CI/);
    expect(fake.prs.find((p) => p.head === a.branch)?.state).toBe('MERGED');
  });

  it('a branch with nothing beyond the base has nothing to merge: no PR, the card is done', async () => {
    const f = fixture();
    const a = await reviewCard(f, {});
    queue.approve(a.id);
    await until(() => status(a.id) === 'done');
    expect(comments(a.id)).toMatch(/não havia o que mesclar/);
    // Only the look at the PRs happened: no PR was opened or merged.
    expect(fake.calls.filter((c) => c.startsWith(f.slug) && !c.includes('pr list'))).toEqual([]);
  });

  it('refuses to send a protected branch of the project, and leaves the card in review', async () => {
    const f = fixture();
    ctx.service.updateApp(f.appId, { protectedBranches: 'main, cb/*' });
    const a = await reviewCard(f, { 'fA.txt': 'a\n' });
    queue.approve(a.id);
    await until(() => !ctx.service.getCard(a.id).mergeQueue);
    expect(status(a.id)).toBe('review');
    expect(comments(a.id)).toMatch(/é protegida/);
    expect(exists(f.repo, `refs/remotes/origin/${a.branch}`)).toBe(false);
  });

  it('a failing ship does not undo the merge; approving again goes straight to the ship', async () => {
    const f = fixture();
    const a = await reviewCard(f, { 'fA.txt': 'a\n' });
    fs.writeFileSync(path.join(f.out, 'SHIP_FAIL'), '');
    queue.approve(a.id);
    await until(() => !ctx.service.getCard(a.id).mergeQueue);
    expect(status(a.id)).toBe('review');
    expect(comments(a.id)).toMatch(/mesclado em `main`, mas o `ship` falhou/);
    expect(comments(a.id)).toMatch(/deploy quebrou/);
    expect(fake.prs.find((p) => p.head === a.branch)?.state).toBe('MERGED');

    fs.rmSync(path.join(f.out, 'SHIP_FAIL'));
    const creates = fake.calls.filter((c) => c.includes('pr create')).length;
    queue.approve(a.id);
    await until(() => status(a.id) === 'done');
    expect(fake.calls.filter((c) => c.includes('pr create')).length).toBe(creates);
    expect(fake.calls.filter((c) => c === `${f.slug}: pr merge https://github.com/${f.slug}/pull/${fake.prs.find((p) => p.head === a.branch)!.n}`)).toHaveLength(1);
    expect(fs.existsSync(path.join(f.out, `ship-${a.id}`))).toBe(true);
  });

  it('cancelling a card that waits takes it out; cancelling the one in progress stops it at the end of the step', async () => {
    const f = fixture();
    const a = await reviewCard(f, { 'fA.txt': 'a\n' });
    const b = await reviewCard(f, { 'fB.txt': 'b\n' });
    let release!: () => void;
    fake.gates.set(a.branch!, new Promise<void>((res) => (release = res)));
    queue.approve(a.id);
    queue.approve(b.id);
    await until(() => (fake.checkCalls.get(a.branch!) ?? 0) >= 1);

    // The board refuses to move or re-approve a card that is in the queue:
    expect(() => ctx.service.moveCard(b.id, { status: 'backlog' }, 'user')).toThrow(/fila de merge/);
    expect(() => ctx.service.requestAdjustments(b.id, 'mude isto')).toThrow(/fila de merge/);
    expect(() => ctx.service.approve(b.id)).toThrow(/já está na fila/);
    // A comment on a queued card is just a comment: it does not send the card back to the agent.
    expect(ctx.service.addUserComment(b.id, 'só uma nota').card.status).toBe('review');

    expect(queue.cancel(b.id).mergeQueue).toBeNull();
    expect(comments(b.id)).toMatch(/fila de merge foi cancelada/);
    queue.cancel(a.id);
    expect(ctx.service.getCard(a.id).mergeQueue).toMatchObject({ cancelRequested: true });
    release();
    await until(() => !ctx.service.getCard(a.id).mergeQueue);
    expect(status(a.id)).toBe('review');
    expect(fake.prs.find((p) => p.head === a.branch)?.state).toBe('OPEN');
    expect(status(b.id)).toBe('review');
    expect(fake.prs.find((p) => p.head === b.branch)).toBeUndefined();
    expect(() => queue.cancel(a.id)).toThrow(/não está na fila/);
  });

  it('a restart resumes the queue: the card that was being merged waits its turn again and finishes', async () => {
    const f = fixture();
    const a = await reviewCard(f, { 'fA.txt': 'a\n' });
    let release!: () => void;
    fake.gates.set(a.branch!, new Promise<void>((res) => (release = res)));
    const first = new MergeQueue(ctx, { exec: fake.exec, ciPollMs: 15, ciGraceMs: 120, mergeRetryMs: 5 });
    first.approve(a.id);
    await until(() => (fake.checkCalls.get(a.branch!) ?? 0) >= 1);
    first.close(); // the Board shuts down in the middle of the CI wait
    release();
    await new Promise((r) => setTimeout(r, 100));
    expect(status(a.id)).toBe('review');
    expect(infoOf(ctx.db, a.id)).toMatchObject({ state: 'running' });

    fake.gates.delete(a.branch!);
    const second = new MergeQueue(ctx, { exec: fake.exec, ciPollMs: 15, ciGraceMs: 120, mergeRetryMs: 5 });
    second.start();
    await until(() => status(a.id) === 'done');
    second.close();
    expect(fake.prs.filter((p) => p.head === a.branch)).toHaveLength(1);
  });

  it('an existing draft PR is marked ready instead of opening another', async () => {
    const f = fixture();
    const a = await reviewCard(f, { 'fA.txt': 'a\n' });
    git(f.repo, 'push', '-q', 'origin', `refs/heads/${a.branch}:refs/heads/${a.branch}`);
    fake.prs.push({ n: 900, slug: f.slug, head: a.branch!, base: 'main', state: 'OPEN', isDraft: true });
    queue.approve(a.id);
    await until(() => status(a.id) === 'done');
    expect(fake.calls).toContain(`${f.slug}: pr ready`);
    expect(fake.calls.some((c) => c === `${f.slug}: pr create ${a.branch}`)).toBe(false);
    expect(fake.prs.find((p) => p.n === 900)).toMatchObject({ state: 'MERGED', isDraft: false });
  });

  it('shows the position and the step through the API, and cancels through it', async () => {
    const f = fixture();
    const a = await reviewCard(f, { 'fA.txt': 'a\n' });
    const b = await reviewCard(f, { 'fB.txt': 'b\n' });
    let release!: () => void;
    fake.gates.set(a.branch!, new Promise<void>((res) => (release = res)));
    const post = (p: string) => fetch(`${url}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((r) => r.json() as Promise<any>);
    expect((await post(`/api/cards/${a.id}/approve`)).status).toBe('review');
    await post(`/api/cards/${b.id}/approve`);
    await until(() => (fake.checkCalls.get(a.branch!) ?? 0) >= 1);

    const list = ((await fetch(`${url}/api/board`).then((r) => r.json())) as { cards: any[] }).cards;
    const ca = list.find((c) => c.id === a.id);
    const cb = list.find((c) => c.id === b.id);
    expect(ca.mergeQueue).toMatchObject({ state: 'running', position: 1, total: 2, step: 'ci', prUrl: expect.stringMatching(/\/pull\/\d+$/) });
    expect(cb.mergeQueue).toMatchObject({ state: 'queued', position: 2, total: 2 });
    const detail = (await fetch(`${url}/api/cards/${a.id}`).then((r) => r.json())) as any;
    expect(detail.card.mergeQueue).toMatchObject({ step: 'ci' });

    expect((await post(`/api/cards/${b.id}/merge-cancel`)).mergeQueue).toBeNull();
    release();
    await until(() => status(a.id) === 'done');
    expect(status(b.id)).toBe('review');
  });
});

describe('gh checks output', () => {
  it('reads the JSON gh prints even when it exits non-zero, and nothing else', () => {
    expect(parseChecks('[{"name":"build","bucket":"fail","link":"u"}]')).toEqual([{ name: 'build', bucket: 'fail', link: 'u' }]);
    expect(parseChecks('[]')).toEqual([]);
    // Without gh's bucket the check's own state is read; an unknown value is never taken as green.
    const buckets = parseChecks('[{"name":"a","state":"SUCCESS"},{"name":"b","state":"FAILURE"},{"name":"c","bucket":"cancel"},{"name":"d","state":"QUEUED"},{"name":"e","bucket":"skipping"},{"name":"f","state":"???"}]');
    expect(buckets?.map((c) => c.bucket)).toEqual(['pass', 'fail', 'fail', 'pending', 'skipping', 'pending']);
    expect(parseChecks('no checks reported')).toBeNull();
    expect(parseChecks('{"a":1}')).toBeNull();
  });
});

describe('card that depends on another (card #124)', { timeout: MERGE_TEST_TIMEOUT }, () => {
  const info = (id: number) => infoOf(ctx.db, id);
  const mergeOrder = (f: Fixture) => {
    git(f.repo, 'fetch', '-q', 'origin');
    return git(f.repo, 'log', '--first-parent', '--format=%s', 'origin/main').split('\n');
  };

  it('is approved first but only enters after the card it depends on is merged', async () => {
    const f = fixture();
    const a = await reviewCard(f, { 'fA.txt': 'a\n' });
    const b = await reviewCard(f, { 'fB.txt': 'b\n' }, a);
    // B starts with the code of A.
    expect(fs.existsSync(path.join(b.worktreePath!, 'fA.txt'))).toBe(true);
    expect(ctx.service.getCard(b.id).baseCard).toMatchObject({ id: a.id, status: 'review' });

    queue.approve(b.id);
    await until(() => !!info(b.id)?.detail);
    // Waits, with the reason, and nothing of it reaches the origin.
    expect(info(b.id)).toMatchObject({ state: 'queued', detail: expect.stringContaining(`Esperando o card #${a.id}`) });
    expect(comments(b.id)).toMatch(new RegExp(`depende do card #${a.id}`));
    await new Promise((r) => setTimeout(r, 150));
    expect(fake.calls.some((c) => c.startsWith(f.slug) && c.includes(b.branch!))).toBe(false);
    expect(status(b.id)).toBe('review');

    queue.approve(a.id);
    await until(() => status(a.id) === 'done' && status(b.id) === 'done');
    // A's PR was merged before B's PR was even opened.
    const order = fake.calls.filter((c) => c.startsWith(f.slug));
    const aMerge = order.findIndex((c) => c.includes('pr merge'));
    const bCreate = order.indexOf(`${f.slug}: pr create ${b.branch}`);
    expect(aMerge).toBeGreaterThan(-1);
    expect(bCreate).toBeGreaterThan(aMerge);
    expect(mergeOrder(f).slice(0, 2)).toEqual([expect.stringMatching(/Merge pull request #\d+ from acme\/cb\/\d+-x/), expect.stringMatching(/Merge pull request #\d+ from acme\/cb\/\d+-x/)]);
    expect(git(f.repo, 'show', 'origin/main:fA.txt')).toBe('a');
    expect(git(f.repo, 'show', 'origin/main:fB.txt')).toBe('b');
    // B's PR carries only B's change on top of the merged A: the base was up to date when it opened.
    expect(mergeOrder(f)[0]).toContain(`${b.branch}`);
  });

  it('goes on when the card it depends on is done by hand, not through the queue', async () => {
    const f = fixture();
    const a = await reviewCard(f, { 'fA.txt': 'a\n' });
    const b = await reviewCard(f, { 'fB.txt': 'b\n' }, a);
    queue.approve(b.id);
    await until(() => !!info(b.id)?.detail);
    // A is not in the queue (it is approved by hand, as in a project that merges by itself).
    ctx.service.approve(a.id);
    await until(() => status(b.id) === 'done');
    expect(git(f.repo, 'show', 'origin/main:fB.txt')).toBe('b');
  });

  it('a card with no dependency is not held back by one that waits', async () => {
    const f = fixture();
    const a = await reviewCard(f, { 'fA.txt': 'a\n' });
    const b = await reviewCard(f, { 'fB.txt': 'b\n' }, a);
    const c = await reviewCard(f, { 'fC.txt': 'c\n' });
    queue.approve(b.id);
    queue.approve(c.id);
    // B is first in line but waits for A; C goes ahead of it.
    await until(() => status(c.id) === 'done');
    expect(status(b.id)).toBe('review');
    expect(info(b.id)?.state).toBe('queued');
    queue.approve(a.id);
    await until(() => status(a.id) === 'done' && status(b.id) === 'done');
    expect(git(f.repo, 'show', 'origin/main:fC.txt')).toBe('c');
  });

  it('when the card it depends on is merged, the dependents outside the queue get the base merged in', async () => {
    const f = fixture();
    const a = await reviewCard(f, { 'fA.txt': 'a\n' });
    const c = await reviewCard(f, { 'fC.txt': 'c\n' }, a);
    queue.approve(a.id);
    await until(() => status(a.id) === 'done');
    await until(() => ctx.service.getCardDetail(c.id).events.some((e) => e.type === 'base_merged'));
    // C was never approved, yet its branch now holds origin/main (A's merge commit).
    git(f.repo, 'fetch', '-q', 'origin');
    expect(spawnSync('git', ['merge-base', '--is-ancestor', 'origin/main', 'HEAD'], { cwd: c.worktreePath!, encoding: 'utf8' }).status).toBe(0);
    expect(comments(c.id)).toMatch(new RegExp(`card #${a.id}, de que este depende, foi concluído`));
    expect(status(c.id)).toBe('review');
    expect(git(c.worktreePath!, 'status', '--porcelain')).toBe('');
  });

  it('a conflict when the base is merged into a dependent in review sends it back to the agent', async () => {
    const f = fixture();
    const x = await reviewCard(f, { 'a.txt': 'versão X\n' });
    const a = await reviewCard(f, { 'fA.txt': 'a\n' });
    const c = await reviewCard(f, { 'a.txt': 'versão C\n' }, a);
    queue.approve(x.id);
    queue.approve(a.id);
    await until(() => status(x.id) === 'done' && status(a.id) === 'done');
    await until(() => status(c.id) === 'ready');
    const back = ctx.service.getCard(c.id);
    expect(back.nextPromptKind).toBe('merge');
    expect(back.nextPrompt).toMatch(/Resolver conflito com a main/);
    expect(back.nextPrompt).toMatch(/a\.txt/);
    expect(comments(c.id)).toMatch(new RegExp(`o card #${a.id}, de que este depende, foi concluído e o merge`));
    expect(ctx.service.getCardDetail(c.id).checklist.map((i) => i.text)).toContain('Resolver conflito com a main');
    // The merge was aborted: the worktree is clean.
    expect(git(back.worktreePath!, 'status', '--porcelain')).toBe('');
  });

  it('leaves a running dependent and one with uncommitted changes alone, telling the second', async () => {
    const f = fixture();
    const a = await reviewCard(f, { 'fA.txt': 'a\n' });
    const dirty = await reviewCard(f, { 'fD.txt': 'd\n' }, a);
    fs.writeFileSync(path.join(dirty.worktreePath!, 'rascunho.txt'), 'sem commit\n');
    queue.approve(a.id);
    await until(() => status(a.id) === 'done');
    await until(() => /alterações não commitadas/.test(comments(dirty.id)));
    expect(fs.readFileSync(path.join(dirty.worktreePath!, 'rascunho.txt'), 'utf8')).toBe('sem commit\n');
    expect(ctx.service.getCardDetail(dirty.id).events.some((e) => e.type === 'base_merged')).toBe(false);
  });
});

// Card #178: the card's merge button uses the queue without approving the card.
describe('merge asked from the card', { timeout: MERGE_TEST_TIMEOUT }, () => {
  it('merges the branch of a card of a project with the queue off and leaves the card and its worktree', async () => {
    const f = fixture({ autoMerge: false });
    const card = await reviewCard(f, { MANUAL: 'x\n' });
    const res = await fetch(`${url}/api/cards/${card.id}/merge`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(((await res.json()) as Card).mergeQueue).toMatchObject({ manual: true });
    await until(() => !infoOf(ctx.db, card.id));
    expect(comments(card.id)).toMatch(/Merge concluído/);
    expect(status(card.id)).toBe('review');
    expect(git(f.origin, 'show', 'main:MANUAL')).toBe('x');
    expect(fs.existsSync(card.worktreePath!)).toBe(true);
  });

  it('with the queue on, leaves ship and clean-up to the approval', async () => {
    const f = fixture();
    const card = await reviewCard(f, { MANUAL: 'x\n' });
    queue.mergeNow(card.id);
    await until(() => !infoOf(ctx.db, card.id));
    expect(status(card.id)).toBe('review');
    expect(fs.existsSync(path.join(f.out, `ship-${card.id}`))).toBe(false);
    queue.approve(card.id);
    await until(() => status(card.id) === 'done');
    expect(fs.existsSync(path.join(f.out, `ship-${card.id}`))).toBe(true);
  });

  it('a conflict on a card that is not in review stays where it is, with the reason', async () => {
    const f = fixture({ autoMerge: false });
    const card = await reviewCard(f, { 'a.txt': 'da branch\n' });
    ctx.service.moveCard(card.id, { status: 'waiting_third_party' }, 'user');
    fs.writeFileSync(path.join(f.repo, 'a.txt'), 'da base\n');
    git(f.repo, 'commit', '-qam', 'base');
    git(f.repo, 'push', '-q', 'origin', 'main');
    queue.mergeNow(card.id);
    await until(() => !infoOf(ctx.db, card.id));
    expect(status(card.id)).toBe('waiting_third_party');
    expect(comments(card.id)).toMatch(/Não fiz o merge/);
  });
});
