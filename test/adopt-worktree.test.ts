import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { adoptMissing, adoptWorktree } from '../src/project/adopt.js';
import { ProjectLifecycle } from '../src/project/lifecycle.js';
import type { Status } from '../src/shared/domain.js';
import { makeContext, tempDir } from './helpers.js';

// Card #188: the worktree an agent made by itself is recorded on its card.

const git = (cwd: string, ...a: string[]) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

function setup() {
  const root = fs.realpathSync(tempDir('dexm-adopt-'));
  const ctx = makeContext({ workspaceDir: root });
  const repo = (name: string, files: Record<string, string> = {}) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    git(dir, 'init', '-q', '-b', 'main');
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), body);
    }
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'init');
    return dir;
  };
  const project = (name: string, dir: string) => ctx.service.createApp({ name, path: dir } as any).id;
  /** A card with one finished run around now (or `ago` ms before). */
  const card = (extra: Record<string, unknown> = {}, ago = 0, status: Status = 'review') => {
    const c = ctx.service.createCard({ title: 'Card', descriptionMd: '', status, labelIds: [], repositoryIds: [], ...extra } as any, 'user', 'manual');
    const at = new Date(Date.now() - ago).toISOString();
    ctx.db.prepare("INSERT INTO executions (card_id, started_at, ended_at, status) VALUES (?, ?, ?, 'success')").run(c.id, at, at);
    return c.id;
  };
  const worktree = (dir: string, branch: string, folder = branch.replace('/', '-')) => {
    const wt = path.join(root, `${path.basename(dir)}-${folder}`);
    git(dir, 'worktree', 'add', '-q', '--no-track', '-b', branch, wt);
    return wt;
  };
  const get = (id: number) => ctx.service.getCard(id);
  return { ctx, root, repo, project, card, worktree, get };
}

describe('adoptWorktree', () => {
  it('records repository, branch and worktree of a card with no project, from the workspace', () => {
    const f = setup();
    const repo = f.repo('jogo');
    const id = f.card();
    const before = f.get(id).updatedAt;
    const wt = f.worktree(repo, `cb/${id}-tema`);
    f.worktree(repo, `cb/${id}9-outro-card`);
    expect(adoptWorktree(f.ctx, id)?.path).toBe(wt);
    expect(f.get(id)).toMatchObject({ repoPath: repo, branch: `cb/${id}-tema`, worktreePath: wt, updatedAt: before });
    expect(adoptWorktree(f.ctx, id)).toBeNull();
  });

  it('ignores a worktree added outside the runs of the card, and the main checkout', () => {
    const f = setup();
    const repo = f.repo('jogo');
    const old = f.card({}, 3_600_000);
    f.worktree(repo, `cb/${old}-de-outro-board`);
    expect(adoptWorktree(f.ctx, old)).toBeNull();
    const id = f.card();
    git(repo, 'checkout', '-q', '-b', `cb/${id}-no-principal`);
    expect(adoptWorktree(f.ctx, id)).toBeNull();
    expect(f.get(id)).toMatchObject({ repoPath: null, branch: null, worktreePath: null });
  });

  it("prefers the project's repository; with a repository on the card, only that one counts", () => {
    const f = setup();
    const a = f.repo('a');
    const b = f.repo('b');
    const inProject = f.card({ appId: f.project('A', a) });
    const wt = f.worktree(a, `cb/${inProject}-x`);
    f.worktree(b, `cb/${inProject}-y`);
    adoptWorktree(f.ctx, inProject);
    expect(f.get(inProject)).toMatchObject({ repoPath: a, worktreePath: wt });
    const fixed = f.card({ repoPath: a });
    f.worktree(b, `cb/${fixed}-x`);
    expect(adoptWorktree(f.ctx, fixed)).toBeNull();
  });

  it("never gives a card of another project the Board's own repository, which would publish it", () => {
    const f = setup();
    const board = f.repo('board');
    f.ctx.publisher = { selfRepo: () => board } as any;
    const other = f.card({ appId: f.project('Outro', f.repo('outro')) });
    f.worktree(board, `cb/${other}-x`);
    expect(adoptWorktree(f.ctx, other)).toBeNull();
    const own = f.card({ appId: f.project('Board', board) });
    const wt = f.worktree(board, `cb/${own}-x`);
    adoptWorktree(f.ctx, own);
    expect(f.get(own).worktreePath).toBe(wt);
  });
});

describe('adoptMissing', () => {
  it('covers the older cards; recording a finished one does not delete its worktree, finishing it again does', async () => {
    const f = setup();
    const repo = f.repo('jogo', { '.dexm/project.yml': 'check: "true"\n' });
    const project = new ProjectLifecycle(f.ctx);
    project.start();
    try {
      const done = f.card({}, 0, 'done');
      const open = f.card();
      const wtDone = f.worktree(repo, `cb/${done}-x`);
      const wtOpen = f.worktree(repo, `cb/${open}-x`);
      expect(adoptMissing(f.ctx).map((w) => w.cardId).sort()).toEqual([done, open].sort());
      expect(f.get(done).worktreePath).toBe(wtDone);
      expect(f.get(open).worktreePath).toBe(wtOpen);
      expect(adoptMissing(f.ctx)).toEqual([]);

      f.ctx.service.addComment(done, { author: 'system', bodyMd: 'qualquer mudança' });
      f.ctx.bus.publish({ type: 'card.changed', cardId: done, data: {} });
      await new Promise((r) => setTimeout(r, 300));
      expect(fs.existsSync(wtDone)).toBe(true);
      expect(f.get(done).worktreePath).toBe(wtDone);

      f.ctx.service.approve(open);
      await expect.poll(() => fs.existsSync(wtOpen), { timeout: 10_000 }).toBe(false);
    } finally {
      project.close();
    }
  });
});
