import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git } from './git.js';

/**
 * The copies the mirror makes of the Board's publish branch (D66), as both sides read them: the mirror,
 * which merges the next copy into the public branch, and the update, which brings the public branch
 * back (D89, D151, card #722).
 *
 * Only plumbing that git has had for a long time (read-tree -m, merge-index, commit-tree): the other
 * machine runs a git older than 2.38, with no `merge-tree --write-tree`.
 */

/** The line the mirror writes in each copy (D66), with the source Board's branch and commit. */
export const COPY_LINE = /^Synced from the Board's (\S+) \(([0-9a-f]{7,40})\)\.$/m;

/**
 * The line of a copy merged in 3 ways (card #722): only what changed in the Board since the base went
 * into the public branch, so what only the public branch has stays. Its tree is then not the Board's
 * tree, and its diff over its parent is exactly what the Board brought.
 */
export const MERGED_LINE = /^Merged into (\S+) against ([0-9a-f]{7,40}), so what only \1 has stays\.$/m;

export function mergedLine(branch: string, against: string): string {
  return `Merged into ${branch} against ${against.slice(0, 7)}, so what only ${branch} has stays.`;
}

export const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 3-way merge of three commits (or trees) in a throwaway index, with the base chosen by the caller.
 * Returns the merged tree, or the files that conflict.
 */
export function mergeTrees(repo: string, base: string, ours: string, theirs: string): { tree: string | null; conflicts: string[] } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-merge-tree-'));
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_INDEX_FILE: path.join(tmp, 'index'), GIT_WORK_TREE: tmp };
    if (!git(repo, ['read-tree', '-i', '-m', base, ours, theirs], env).ok) return { tree: null, conflicts: [] };
    const unmerged = git(repo, ['ls-files', '--unmerged'], env);
    if (!unmerged.ok) return { tree: null, conflicts: [] };
    if (unmerged.out && !git(repo, ['merge-index', '-q', 'git-merge-one-file', '-a'], env).ok) {
      const names = new Set(
        git(repo, ['ls-files', '--unmerged'], env)
          .out.split('\n')
          .map((l) => l.split('\t')[1])
          .filter(Boolean),
      );
      return { tree: null, conflicts: [...names] };
    }
    const written = git(repo, ['write-tree'], env);
    return { tree: written.ok ? written.out : null, conflicts: [] };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** The tree of `commit` without the paths the mirror leaves out, through a throwaway index. */
export function treeWithout(repo: string, commit: string, exclude: string[]): { tree: string | null; error: string } {
  const index = path.join(os.tmpdir(), `cb-tree-index-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  const env = { ...process.env, GIT_INDEX_FILE: index };
  try {
    const rt = git(repo, ['read-tree', commit], env);
    if (!rt.ok) return { tree: null, error: `\`git read-tree\` falhou: ${rt.out}` };
    for (const p of exclude) {
      // -f: the same path loose in the checkout makes git refuse; --cached never touches that file.
      const rm = git(repo, ['rm', '--cached', '-r', '-f', '-q', '--ignore-unmatch', '--', p], env);
      if (!rm.ok) return { tree: null, error: `Não consegui tirar \`${p}\` da árvore: ${rm.out}` };
    }
    const wt = git(repo, ['write-tree'], env);
    return wt.ok ? { tree: wt.out, error: '' } : { tree: null, error: `\`git write-tree\` falhou: ${wt.out}` };
  } finally {
    fs.rmSync(index, { force: true });
  }
}

export interface OwnCopiesOptions {
  /** Where `branch` is in `repo`, when not under its own name (the mirror keeps it at refs/board/<branch>). */
  ref?: string;
  /** Stop after this many. */
  limit?: number;
}

/**
 * Commits reachable from `range` (newest first) that are mirror copies of `branch` of this very install
 * (card #721): the message names the branch and a commit `branch` already has, and
 * - a whole-tree copy (before card #722) has that commit's tree without the paths the mirror leaves out.
 *   Message alone is not enough there: anyone who can push to the remote can write it;
 * - a copy merged in 3 ways (card #722) says so in another line. Its tree also has what the public branch
 *   had, so it cannot match. What such a copy carries is never applied by the update: only its parents
 *   are merged, and the copy is recorded with the tree this branch already has (`mergeSnapshots`). A
 *   commit that only claims to be one brings nothing in, and its parents still show as new.
 */
export function ownCopies(repo: string, range: string | string[], branch: string, exclude: string[], opts: OwnCopiesOptions = {}): string[] {
  const ref = opts.ref ?? branch;
  const revs = Array.isArray(range) ? range : [range];
  const log = git(repo, ['log', '-E', `--grep=^Synced from the Board's ${escapeRegex(branch)} \\(`, '--format=%H%x1f%B%x1e', ...revs]);
  if (!log.ok) return [];
  const pathspec = ['--', '.', ...exclude.map((p) => `:(exclude)${p}`)];
  const own: string[] = [];
  for (const entry of log.out.split('\x1e')) {
    const [sha, body] = entry.trim().split('\x1f');
    const m = body ? COPY_LINE.exec(body) : null;
    if (!sha || !m || m[1] !== branch) continue;
    const source = git(repo, ['rev-parse', '--verify', '--quiet', `${m[2]}^{commit}`]);
    if (!source.ok || !git(repo, ['merge-base', '--is-ancestor', source.out, ref]).ok) continue;
    if (MERGED_LINE.test(body) || git(repo, ['diff', '--quiet', source.out, sha, ...pathspec]).ok) own.push(sha);
    if (opts.limit && own.length >= opts.limit) break;
  }
  return own;
}

/** The source commit a copy names, resolved in `repo`, or null. */
export function copySource(repo: string, copy: string): string | null {
  const m = COPY_LINE.exec(git(repo, ['log', '-1', '--format=%B', copy]).out);
  if (!m) return null;
  const source = git(repo, ['rev-parse', '--verify', '--quiet', `${m[2]}^{commit}`]);
  return source.ok ? source.out : null;
}
