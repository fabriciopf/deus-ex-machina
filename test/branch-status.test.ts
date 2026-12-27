import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BranchStatusService } from '../src/project/branch-status.js';
import { defaultExec, type Exec } from '../src/project/merge-queue.js';
import type { BranchStatus } from '../src/shared/domain.js';
import { BranchBox } from '../src/ui/BranchStatusView';
import { makeContext, tempDir } from './helpers.js';

// Card #178: where a card's branch stands against origin's base, and the icon and button that show it.

const git = (cwd: string, ...a: string[]) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const commit = (cwd: string, file: string, body: string) => {
  fs.writeFileSync(path.join(cwd, file), body);
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-q', '-m', file);
};

/** A card with a worktree of a clone whose origin answers to a GitHub URL. */
function setup(exec?: Exec) {
  const ctx = makeContext();
  ctx.config.defaultBaseBranch = 'main';
  const origin = tempDir('dexm-bs-origin-');
  git(origin, 'init', '-q', '--bare', '-b', 'main');
  const repo = tempDir('dexm-bs-repo-');
  git(repo, 'clone', '-q', origin, '.');
  git(repo, 'checkout', '-q', '-b', 'main');
  commit(repo, 'a.txt', 'um\n');
  git(repo, 'push', '-q', '-u', 'origin', 'main');
  git(repo, 'remote', 'set-url', 'origin', 'https://github.com/acme/bs.git');
  git(repo, 'config', `url.${origin}.insteadOf`, 'https://github.com/acme/bs.git');
  const card = ctx.service.createCard({ title: 'Feature', descriptionMd: '', status: 'review', repoPath: repo, labelIds: [], repositoryIds: [] } as any, 'user', 'manual');
  const wt = path.join(tempDir('dexm-bs-wt-'), 'wt');
  git(repo, 'worktree', 'add', '-q', '--no-track', '-b', `cb/${card.id}-x`, wt, 'origin/main');
  ctx.service.setRunFields(card.id, { worktreePath: wt, branch: `cb/${card.id}-x` });
  const service = new BranchStatusService(ctx, exec);
  const moveBase = (file: string, body: string) => {
    commit(repo, file, body);
    git(repo, 'push', '-q', 'origin', 'main');
  };
  return { ctx, repo, wt, id: card.id, service, moveBase };
}

describe('BranchStatusService', () => {
  it('follows the branch: empty, dirty, ready, behind, conflict', async () => {
    const f = setup();
    expect(await f.service.one(f.id)).toMatchObject({ state: 'empty', base: 'main', ahead: 0, blocked: 'nothing' });
    fs.writeFileSync(path.join(f.wt, 'novo.txt'), 'x\n');
    expect(await f.service.one(f.id)).toMatchObject({ state: 'dirty', blocked: 'dirty' });
    git(f.wt, 'add', '.');
    git(f.wt, 'commit', '-q', '-m', 'novo');
    expect(await f.service.one(f.id)).toMatchObject({ state: 'ready', ahead: 1, behind: 0, blocked: null });
    f.moveBase('b.txt', 'base\n');
    expect(await f.service.one(f.id)).toMatchObject({ state: 'behind', ahead: 1, behind: 1, blocked: null });
    f.moveBase('novo.txt', 'outra coisa\n');
    expect(await f.service.one(f.id)).toMatchObject({ state: 'conflict' });
  });

  it('tells a branch merged by a merge commit from one that never had commits', async () => {
    const f = setup();
    commit(f.wt, 'novo.txt', 'x\n');
    git(f.repo, 'merge', '-q', '--no-ff', '-m', 'merge', `cb/${f.id}-x`);
    git(f.repo, 'push', '-q', 'origin', 'main');
    expect(await f.service.one(f.id)).toMatchObject({ state: 'merged', ahead: 0, blocked: 'nothing' });
  });

  it('finds the conflict with a git that has no merge-tree --write-tree', async () => {
    const old: Exec = (cmd, args, cwd, opts) =>
      args.includes('--write-tree') ? Promise.resolve({ code: 129, stdout: '', stderr: 'usage' }) : defaultExec(cmd, args, cwd, opts);
    const f = setup(old);
    commit(f.wt, 'a.txt', 'da branch\n');
    f.moveBase('b.txt', 'base\n');
    expect(await f.service.one(f.id)).toMatchObject({ state: 'behind' });
    f.moveBase('a.txt', 'da base\n');
    expect(await f.service.one(f.id)).toMatchObject({ state: 'conflict' });
  });

  it('a pass caches every card with a worktree and tells the screens only about changes', async () => {
    const f = setup();
    let events = 0;
    f.ctx.bus.subscribe((m) => void (m.type === 'branches.changed' && events++));
    await f.service.refresh();
    await f.service.refresh();
    expect(events).toBe(1);
    expect(f.service.snapshot()[f.id]).toMatchObject({ state: 'empty' });
    f.service.close();
  });
});

describe('BranchBox', () => {
  const status = (extra: Partial<BranchStatus> = {}): BranchStatus => ({ state: 'ready', base: 'main', branch: 'cb/1-x', ahead: 2, behind: 0, dirty: false, blocked: null, ...extra });
  const render = (s: BranchStatus) => renderToStaticMarkup(createElement(BranchBox, { status: s, onMerge: async () => undefined }));

  it('shows the colored state and the merge button, disabled with the reason when blocked', () => {
    expect(render(status())).toMatch(/b-ready.*Pronta para o merge.*Fazer merge na main/);
    const busy = render(status({ blocked: 'running' }));
    expect(busy).toMatch(/disabled=""/);
    expect(busy).toMatch(/O agente está com o card/);
    expect(render(status({ state: 'merged', ahead: 0, blocked: 'nothing' }))).not.toMatch(/<button/);
  });
});
