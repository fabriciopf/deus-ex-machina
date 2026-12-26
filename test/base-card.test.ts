import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { gitHandoff, handoffBase } from '../src/runner/handoff.js';
import { ensureWorkdir, resolveBase, WorkdirError } from '../src/runner/worktree.js';
import { makeContext, tempDir } from './helpers.js';

// Card #124: a card whose base is another card ("depende de #N").

const run = (cwd: string, ...a: string[]) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

function repoWithMain(): string {
  const repo = tempDir('cb-dep-');
  run(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'oi\n');
  run(repo, 'add', '.');
  run(repo, 'commit', '-q', '-m', 'init');
  return repo;
}

/** A branch `name` off main with one commit that adds `file`. */
function branchWith(repo: string, name: string, file: string): void {
  run(repo, 'branch', name, 'main');
  const wt = path.join(tempDir('cb-dep-wt-'), 'w');
  run(repo, 'worktree', 'add', '-q', wt, name);
  fs.writeFileSync(path.join(wt, file), `${file}\n`);
  run(wt, 'add', '.');
  run(wt, 'commit', '-q', '-m', `add ${file}`);
  run(repo, 'worktree', 'remove', '--force', wt);
}

describe('the base card field', () => {
  const ctx = makeContext();
  const s = ctx.service;
  const mk = (title: string, extra: Record<string, unknown> = {}) => s.createCard({ title, descriptionMd: '', ...extra } as any, 'user', 'manual');

  it('starts empty: the card depends on none and the base is the branch', () => {
    const c = mk('Sozinho');
    expect(c.baseCardId).toBeNull();
    expect(c.baseCard).toBeNull();
  });

  it('is set on creation and shows the card it depends on, in the card and in the board list', () => {
    const a = mk('F1a');
    const b = mk('F1b', { baseCardId: a.id });
    expect(b.baseCardId).toBe(a.id);
    expect(b.baseCard).toMatchObject({ id: a.id, title: 'F1a', status: 'backlog', branch: null });
    const listed = s.listCards({}).find((c) => c.id === b.id)!;
    expect(listed.baseCard).toMatchObject({ id: a.id, title: 'F1a' });
    expect(s.listCards({}).find((c) => c.id === a.id)!.baseCard).toBeNull();
    // The dependency follows the other card's status and branch.
    s.setRunFields(a.id, { worktreePath: '/tmp/x', branch: 'cb/1-f1a' });
    expect(s.getCard(b.id).baseCard).toMatchObject({ branch: 'cb/1-f1a' });
  });

  it('is changed and cleared by an update, and the change is recorded', () => {
    const a = mk('A');
    const b = mk('B');
    expect(s.updateCard(b.id, { baseCardId: a.id }, 'user').baseCardId).toBe(a.id);
    expect(s.getCardDetail(b.id).events.some((e) => e.type === 'updated' && (e.payload as any).fields.includes('baseCardId'))).toBe(true);
    expect(s.updateCard(b.id, { baseCardId: null }, 'user')).toMatchObject({ baseCardId: null, baseCard: null });
  });

  it('refuses a card that does not exist, itself and a cycle', () => {
    const a = mk('A');
    const b = mk('B', { baseCardId: a.id });
    const c = mk('C', { baseCardId: b.id });
    expect(() => mk('X', { baseCardId: 99999 })).toThrow(/não existe/);
    expect(() => s.updateCard(a.id, { baseCardId: a.id }, 'user')).toThrow(/de si mesmo/);
    expect(() => s.updateCard(a.id, { baseCardId: c.id }, 'user')).toThrow(/ciclo/);
    expect(() => s.updateCard(a.id, { baseCardId: 'abc' as any }, 'user')).toThrow(/número de um card/);
    expect(s.getCard(a.id).baseCardId).toBeNull();
  });

  it('lists the dependents of a card, the archived ones left out', () => {
    const a = mk('A');
    const b = mk('B', { baseCardId: a.id });
    const c = mk('C', { baseCardId: a.id });
    s.setArchived(c.id, true, 'user');
    expect(s.dependentsOf(a.id).map((x) => x.id)).toEqual([b.id]);
  });

  it('deleting the card it depends on leaves the dependent with no base', () => {
    const a = mk('A');
    const b = mk('B', { baseCardId: a.id });
    ctx.db.prepare('DELETE FROM cards WHERE id = ?').run(a.id);
    expect(s.getCard(b.id)).toMatchObject({ baseCardId: null, baseCard: null });
  });
});

describe('the worktree of a card that depends on another', () => {
  const defaults = { defaultBaseBranch: 'main' };

  it('starts from the branch of the card it depends on, so it already has its code', () => {
    const repo = repoWithMain();
    branchWith(repo, 'cb/1-f1a', 'f1a.txt');
    const r = resolveBase(repo, { baseBranch: null, baseCard: { id: 1, status: 'review', branch: 'cb/1-f1a' } }, defaults);
    expect(r.ref).toBe('cb/1-f1a');
    expect(r.note).toMatch(/depende do card #1/);
  });

  it('ensureWorkdir creates the worktree with the files of the other card', () => {
    const repo = repoWithMain();
    branchWith(repo, 'cb/1-f1a', 'f1a.txt');
    const ctx = makeContext({ worktreeRoot: tempDir('cb-dep-root-') });
    const a = ctx.service.createCard({ title: 'F1a', descriptionMd: '', repoPath: repo } as any, 'user', 'manual');
    ctx.service.setRunFields(a.id, { worktreePath: null, branch: 'cb/1-f1a' });
    const b = ctx.service.createCard({ title: 'F1b', descriptionMd: '', repoPath: repo, baseCardId: a.id } as any, 'user', 'manual');
    const w = ensureWorkdir(ctx.service.getCard(b.id), ctx.config);
    expect(w.created).toBe(true);
    expect(fs.existsSync(path.join(w.worktreePath!, 'f1a.txt'))).toBe(true);
    expect(w.baseNote).toMatch(/depende do card/);
    // Its own branch, not the other card's.
    expect(w.branch).toMatch(/^cb\/\d+-f1b/);
    expect(run(w.worktreePath!, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(w.branch);
  });

  it('fails clearly when the card it depends on has no branch yet', () => {
    const repo = repoWithMain();
    expect(() => resolveBase(repo, { baseBranch: null, baseCard: { id: 7, status: 'backlog', branch: null } }, defaults)).toThrow(WorkdirError);
    expect(() => resolveBase(repo, { baseBranch: null, baseCard: { id: 7, status: 'backlog', branch: null } }, defaults)).toThrow(/card #7, que ainda não tem branch/);
    // A branch recorded on the card that no longer exists in the repo, with the card not done: same.
    expect(() => resolveBase(repo, { baseBranch: null, baseCard: { id: 7, status: 'review', branch: 'cb/7-sumiu' } }, defaults)).toThrow(/card #7/);
  });

  it('starts from the base branch once the card it depends on is done and merged', () => {
    const repo = repoWithMain();
    branchWith(repo, 'cb/1-f1a', 'f1a.txt');
    run(repo, 'merge', '-q', '--no-ff', '-m', 'merge f1a', 'cb/1-f1a');
    const merged = resolveBase(repo, { baseBranch: null, baseCard: { id: 1, status: 'done', branch: 'cb/1-f1a' } }, defaults);
    expect(merged).toEqual({ ref: 'main', note: null });
    // Done and its branch deleted after the merge: the code is on the base.
    run(repo, 'branch', '-q', '-d', 'cb/1-f1a');
    expect(resolveBase(repo, { baseBranch: null, baseCard: { id: 1, status: 'done', branch: 'cb/1-f1a' } }, defaults)).toEqual({ ref: 'main', note: null });
  });

  it('keeps the branch of a card that is done but whose code never reached the base', () => {
    const repo = repoWithMain();
    branchWith(repo, 'cb/1-f1a', 'f1a.txt');
    expect(resolveBase(repo, { baseBranch: null, baseCard: { id: 1, status: 'done', branch: 'cb/1-f1a' } }, defaults).ref).toBe('cb/1-f1a');
  });

  it('the handoff compares the dependent with the branch it started from while that card is not done', () => {
    expect(handoffBase({ baseBranch: null, baseCard: { id: 1, title: 't', status: 'review', branch: 'cb/1-f1a', worktreePath: null } }, 'main')).toBe('cb/1-f1a');
    expect(handoffBase({ baseBranch: null, baseCard: { id: 1, title: 't', status: 'done', branch: 'cb/1-f1a', worktreePath: null } }, 'main')).toBe('main');
    expect(handoffBase({ baseBranch: 'dev', baseCard: null }, 'main')).toBe('dev');
    const repo = repoWithMain();
    branchWith(repo, 'cb/1-f1a', 'f1a.txt');
    const wt = path.join(tempDir('cb-dep-h-'), 'w');
    run(repo, 'worktree', 'add', '-q', '-b', 'cb/2-f1b', wt, 'cb/1-f1a');
    fs.writeFileSync(path.join(wt, 'f1b.txt'), 'b\n');
    run(wt, 'add', '.');
    run(wt, 'commit', '-q', '-m', 'add f1b');
    // Against main the diff would also list A's file; against A's branch only B's commit.
    expect(gitHandoff(wt, 'main')?.log).toMatch(/add f1a/);
    const g = gitHandoff(wt, 'cb/1-f1a');
    expect(g?.log).toMatch(/add f1b/);
    expect(g?.log).not.toMatch(/add f1a/);
  });
});

describe('the base card over the API', () => {
  it('POST and PATCH /api/cards carry baseCardId, and a bad one is a 400', async () => {
    const { buildApp } = await import('../src/server/app.js');
    const ctx = makeContext();
    const app = await buildApp(ctx, { serveUi: false });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const url = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
    const send = (method: string, p: string, body: unknown) => fetch(`${url}${p}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    try {
      const a = await (await send('POST', '/api/cards', { title: 'F1a' })).json();
      const b = await (await send('POST', '/api/cards', { title: 'F1b', baseCardId: a.id })).json();
      expect(b).toMatchObject({ baseCardId: a.id, baseCard: { id: a.id, title: 'F1a' } });
      const cleared = await (await send('PATCH', `/api/cards/${b.id}`, { baseCardId: null })).json();
      expect(cleared.baseCardId).toBeNull();
      const cycle = await send('PATCH', `/api/cards/${a.id}`, { baseCardId: b.id });
      expect(cycle.status).toBe(200);
      const loop = await send('PATCH', `/api/cards/${b.id}`, { baseCardId: a.id });
      expect(loop.status).toBe(400);
      expect((await loop.json()).message ?? '').toMatch(/ciclo/);
    } finally {
      await app.close();
    }
  });
});
