import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FastifyInstance } from 'fastify';
import { ProjectLifecycle } from '../src/project/lifecycle.js';
import { ensureWorkdir } from '../src/runner/worktree.js';
import { buildApp } from '../src/server/app.js';
import type { Card } from '../src/shared/domain.js';
import { makeContext, tempDir } from './helpers.js';

const git = (cwd: string, ...a: string[]) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const ok = (cwd: string, ...a: string[]) => spawnSync('git', a, { cwd, encoding: 'utf8' }).status === 0;

/** A 1x1 PNG. */
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');

/** The contract the tests use: every script leaves a trace in $OUT (outside the worktree). */
const CONTRACT = `setup: sh scripts/setup.sh
check: sh scripts/check.sh
preview: sh scripts/preview.sh
preview_stop: sh scripts/preview-stop.sh
teardown: sh scripts/teardown.sh
preview_slots: 1
env:
  PORT: "{card.slot * 10}"
`;

function scripts(out: string): Record<string, string> {
  return {
    'scripts/setup.sh': `echo "$CARD_ID $BRANCH $SLOT" > "${out}/setup-$CARD_ID"\ncp "${out}/local.properties" "$WORKTREE/local.properties"\n`,
    'scripts/check.sh': `if [ -f "$WORKTREE/BROKEN" ]; then echo "teste X falhou" >&2; exit 3; fi\nmkdir -p build/dexm/flow\nnode -e "require('fs').writeFileSync('build/dexm/flow/tela.png', Buffer.from(process.env.PNG_HEX, 'hex'))"\necho video > build/dexm/fluxo.mp4\necho ok\n`,
    'scripts/preview.sh': `echo "$CARD_ID $SLOT $PORT" >> "${out}/preview"\n`,
    'scripts/preview-stop.sh': `echo "$CARD_ID" >> "${out}/preview-stop"\n`,
    'scripts/teardown.sh': `echo "$CARD_ID" >> "${out}/teardown"\n`,
  };
}

interface Fixture {
  origin: string;
  repo: string;
  out: string;
}

/** A bare origin and a clone whose main has the contract (or not), pushed. */
function fixture(withContract = true): Fixture {
  const origin = tempDir('dexm-origin-');
  git(origin, 'init', '-q', '--bare', '-b', 'main');
  const repo = tempDir('dexm-repo-');
  git(repo, 'clone', '-q', origin, '.');
  git(repo, 'checkout', '-q', '-b', 'main');
  const out = tempDir('dexm-out-');
  fs.writeFileSync(path.join(out, 'local.properties'), 'sdk.dir=/x\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'build/\nlocal.properties\n');
  if (withContract) {
    fs.mkdirSync(path.join(repo, '.dexm'));
    fs.writeFileSync(path.join(repo, '.dexm', 'project.yml'), CONTRACT);
    for (const [rel, body] of Object.entries(scripts(out))) {
      fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
      fs.writeFileSync(path.join(repo, rel), body);
    }
  }
  fs.writeFileSync(path.join(repo, 'a.txt'), 'oi\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  git(repo, 'push', '-q', '-u', 'origin', 'main');
  return { origin, repo, out };
}

const ctx = makeContext();
ctx.config.defaultBaseBranch = 'main';
process.env.PNG_HEX = PNG.toString('hex');
const project = new ProjectLifecycle(ctx);
ctx.project = project;
let app: FastifyInstance;
let url: string;

beforeAll(async () => {
  project.start();
  app = await buildApp(ctx, { serveUi: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  url = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
});

afterAll(async () => {
  project.close();
  await app.close();
});

/** A card in review with its own worktree on cb/<id>-x, created like the runner does, setup included. */
async function cardWithWorktree(f: Fixture, commit = true): Promise<Card> {
  const card = ctx.service.createCard({ title: 'Feature', descriptionMd: '', status: 'review', repoPath: f.repo, labelIds: [], repositoryIds: [] } as any, 'user', 'manual');
  const branch = `cb/${card.id}-x`;
  const wt = path.join(tempDir('dexm-wt-'), `repo-cb-${card.id}`);
  git(f.repo, 'worktree', 'add', '-q', '--no-track', '-b', branch, wt, 'origin/main');
  ctx.service.setRunFields(card.id, { worktreePath: wt, branch });
  const note = await project.setup(ctx.service.getCard(card.id), wt, branch);
  expect(note).toMatch(/setup do projeto .* passou/);
  if (commit) {
    fs.writeFileSync(path.join(wt, `f${card.id}.txt`), 'x\n');
    git(wt, 'add', '.');
    git(wt, 'commit', '-q', '-m', `feature ${card.id}`);
  }
  return ctx.service.getCard(card.id);
}

/** Merges the card's branch into origin/main, as the PR merge would. */
function mergeIntoMain(f: Fixture, card: Card): void {
  git(card.worktreePath!, 'push', '-q', 'origin', `${card.branch}`);
  git(f.repo, 'fetch', '-q', 'origin');
  git(f.repo, 'merge', '-q', '--no-ff', '-m', 'merge', `origin/${card.branch}`);
  git(f.repo, 'push', '-q', 'origin', 'main');
}

const comments = (id: number) => ctx.service.getCardDetail(id).comments.map((c) => c.bodyMd).join('\n---\n');

async function until(fn: () => boolean, ms = 15000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function mcp() {
  const c = new Client({ name: 'test', version: '0' });
  await c.connect(new StreamableHTTPClientTransport(new URL('/mcp', url)));
  return c;
}
const text = (r: any) => r.content.map((c: any) => c.text).join('\n');

describe('project contract life cycle (card #121)', () => {
  it('setup runs in the new worktree with CARD_ID, BRANCH and SLOT, and copies local.properties', async () => {
    const f = fixture();
    const card = await cardWithWorktree(f, false);
    expect(fs.readFileSync(path.join(f.out, `setup-${card.id}`), 'utf8').trim()).toBe(`${card.id} cb/${card.id}-x 0`);
    expect(fs.existsSync(path.join(card.worktreePath!, 'local.properties'))).toBe(true);
  });

  it('the runner knows when it created the worktree (setup runs only then)', () => {
    const f = fixture();
    const card = ctx.service.createCard({ title: 'Nasce', descriptionMd: '', status: 'backlog', repoPath: f.repo, labelIds: [], repositoryIds: [] } as any, 'user', 'manual');
    const first = ensureWorkdir(card, { ...ctx.config, workspaceDir: null, worktreeRoot: tempDir('dexm-root-') } as any);
    expect(first.created).toBe(true);
    ctx.service.setRunFields(card.id, { worktreePath: first.worktreePath, branch: first.branch });
    const again = ensureWorkdir(ctx.service.getCard(card.id), { ...ctx.config, workspaceDir: null } as any);
    expect(again.created).toBe(false);
    expect(again.worktreePath).toBe(first.worktreePath);
  });

  it('a failing check refuses card_submit_for_review with the error output; the card stays', async () => {
    const f = fixture();
    const card = await cardWithWorktree(f);
    ctx.service.moveCard(card.id, { status: 'running' }, 'system');
    fs.writeFileSync(path.join(card.worktreePath!, 'BROKEN'), '');
    const c = await mcp();
    const r = await c.callTool({ name: 'card_submit_for_review', arguments: { id: card.id, summary: 'feito' } });
    await c.close();
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/Entrega recusada/);
    expect(text(r)).toMatch(/teste X falhou/);
    expect(ctx.service.getCard(card.id).status).toBe('running');
  });

  it('a green check lets the card into review and attaches build/dexm/', async () => {
    const f = fixture();
    const card = await cardWithWorktree(f);
    ctx.service.moveCard(card.id, { status: 'running' }, 'system');
    const c = await mcp();
    const r = await c.callTool({ name: 'card_submit_for_review', arguments: { id: card.id, summary: 'feito' } });
    await c.close();
    expect(r.isError).toBeFalsy();
    const after = ctx.service.getCard(card.id);
    expect(after.status).toBe('review');
    const all = comments(card.id);
    expect(all).toMatch(/check do projeto .* passou/);
    expect(all).toMatch(/!\[flow\/tela\.png\]\(\/images\/[a-f0-9]{32}\.png\)/);
    const video = after.links.find((l) => l.kind === 'file' && l.title === 'fluxo.mp4');
    expect(video && fs.readFileSync(video.value, 'utf8')).toBe('video\n');
  });

  it('a repository without .dexm/project.yml delivers as before', async () => {
    const f = fixture(false);
    const card = ctx.service.createCard({ title: 'Sem contrato', descriptionMd: '', status: 'ready', repoPath: f.repo, labelIds: [], repositoryIds: [] } as any, 'user', 'manual');
    ctx.service.moveCard(card.id, { status: 'running' }, 'system');
    const wt = path.join(tempDir('dexm-wt-'), 'w');
    git(f.repo, 'worktree', 'add', '-q', '-b', `cb/${card.id}-y`, wt, 'origin/main');
    ctx.service.setRunFields(card.id, { worktreePath: wt, branch: `cb/${card.id}-y` });
    expect(await project.setup(ctx.service.getCard(card.id), wt, `cb/${card.id}-y`)).toBeNull();
    const c = await mcp();
    const r = await c.callTool({ name: 'card_submit_for_review', arguments: { id: card.id, summary: 'feito' } });
    await c.close();
    expect(r.isError).toBeFalsy();
    ctx.service.moveCard(card.id, { status: 'done' }, 'user');
    await new Promise((r) => setTimeout(r, 300));
    expect(fs.existsSync(wt)).toBe(true);
    expect(ctx.service.getCard(card.id).worktreePath).toBe(wt);
  });

  it('"Testar" runs the preview; with one slot, the next card takes it and the previous one is stopped', async () => {
    const f = fixture();
    const a = await cardWithWorktree(f);
    const b = await cardWithWorktree(f);
    const res = await fetch(`${url}/api/cards/${a.id}/preview`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(200);
    await until(() => /O preview .* passou/.test(comments(a.id)));
    expect((await (await fetch(`${url}/api/cards/${a.id}/project`)).json()).preview).toMatchObject({ slot: 0, running: false });
    const second = await project.preview(b.id);
    expect(second).toEqual({ slot: 0, replaced: a.id });
    await until(() => /O preview .* passou/.test(comments(b.id)));
    expect(fs.readFileSync(path.join(f.out, 'preview'), 'utf8')).toBe(`${a.id} 0 0\n${b.id} 0 0\n`);
    expect(fs.readFileSync(path.join(f.out, 'preview-stop'), 'utf8')).toBe(`${a.id}\n`);
    expect(comments(a.id)).toMatch(new RegExp(`derrubado pelo "Testar" do card #${b.id}`));
    expect(project.info(a.id).preview).toBeNull();
  });

  it('done: teardown, worktree removed, merged branch deleted locally and on origin', async () => {
    const f = fixture();
    const card = await cardWithWorktree(f);
    mergeIntoMain(f, card);
    expect(ok(f.repo, 'rev-parse', '--verify', `refs/remotes/origin/${card.branch}`)).toBe(true);
    ctx.service.moveCard(card.id, { status: 'done' }, 'user');
    await until(() => /Limpeza do card/.test(comments(card.id)));
    expect(fs.existsSync(card.worktreePath!)).toBe(false);
    expect(ok(f.repo, 'rev-parse', '--verify', `refs/heads/${card.branch}`)).toBe(false);
    expect(spawnSync('git', ['ls-remote', '--heads', f.origin, card.branch!], { encoding: 'utf8' }).stdout.trim()).toBe('');
    expect(fs.readFileSync(path.join(f.out, 'teardown'), 'utf8')).toBe(`${card.id}\n`);
    expect(ctx.service.getCard(card.id)).toMatchObject({ worktreePath: null, branch: null });
  });

  it('archived with an unmerged branch: the worktree goes, the branch stays', async () => {
    const f = fixture();
    const card = await cardWithWorktree(f);
    ctx.service.setArchived(card.id, true, 'user');
    await until(() => /Limpeza do card/.test(comments(card.id)));
    expect(fs.existsSync(card.worktreePath!)).toBe(false);
    expect(ok(f.repo, 'rev-parse', '--verify', `refs/heads/${card.branch}`)).toBe(true);
    expect(comments(card.id)).toMatch(/ainda não está em `origin\/main`/);
    expect(ctx.service.getCard(card.id)).toMatchObject({ worktreePath: null, branch: card.branch });
  });

  it('a worktree with uncommitted work stays', async () => {
    const f = fixture();
    const card = await cardWithWorktree(f);
    fs.writeFileSync(path.join(card.worktreePath!, 'rascunho.txt'), 'wip');
    ctx.service.moveCard(card.id, { status: 'done' }, 'user');
    await until(() => /Limpeza do card/.test(comments(card.id)));
    expect(fs.existsSync(card.worktreePath!)).toBe(true);
    expect(comments(card.id)).toMatch(/alterações não commitadas/);
  });

  it('daily sweep: removes merged worktrees, keeps unmerged ones and those of cards in progress', async () => {
    const f = fixture();
    const done = await cardWithWorktree(f);
    const busy = await cardWithWorktree(f);
    const open = await cardWithWorktree(f);
    mergeIntoMain(f, done);
    mergeIntoMain(f, busy);
    // An orphan worktree of a branch already merged, with no card.
    const orphan = path.join(tempDir('dexm-wt-'), 'orphan');
    git(f.repo, 'worktree', 'add', '-q', '-b', 'feature/velha', orphan, 'origin/main');
    // The done card was left behind (as before this feature): the sweep cleans it.
    ctx.db.prepare("UPDATE cards SET status = 'done' WHERE id = ?").run(done.id);
    ctx.service.moveCard(busy.id, { status: 'running' }, 'system');
    const report = await project.sweep();
    expect(report.removed).toEqual(expect.arrayContaining([done.worktreePath, orphan]));
    expect(fs.existsSync(done.worktreePath!)).toBe(false);
    expect(fs.existsSync(orphan)).toBe(false);
    expect(fs.existsSync(busy.worktreePath!)).toBe(true);
    expect(fs.existsSync(open.worktreePath!)).toBe(true);
    expect(fs.existsSync(f.repo)).toBe(true);
    expect(report.kept.some((k) => k.path === busy.worktreePath)).toBe(true);
    expect(ctx.service.getCard(done.id).worktreePath).toBeNull();
  });
});
