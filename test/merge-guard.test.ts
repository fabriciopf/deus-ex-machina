import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disallowedTools } from '../src/runner/agents.js';

// Card #166: agents may `gh pr merge` a PR of a cb/* branch; bin/merge-guard.mjs refuses the rest.
const GUARD = path.resolve(__dirname, '..', 'bin', 'merge-guard.mjs');
let dir: string;

/** A fake `gh pr view` that answers from a table keyed by the selector. */
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-guard-'));
  const table = {
    '12': { headRefName: 'cb/166-x', baseRefName: 'develop', isCrossRepository: false, state: 'OPEN' },
    '16': { headRefName: 'cb/9-y', baseRefName: 'main', isCrossRepository: false, state: 'OPEN' },
    '13': { headRefName: 'feature/x', baseRefName: 'main', isCrossRepository: false, state: 'OPEN' },
    '14': { headRefName: 'cb/9-y', baseRefName: 'production', isCrossRepository: false, state: 'OPEN' },
    '15': { headRefName: 'cb/9-y', baseRefName: 'develop', isCrossRepository: true, state: 'OPEN' },
    '': { headRefName: 'cb/1-current', baseRefName: 'develop', isCrossRepository: false, state: 'OPEN' },
  };
  fs.writeFileSync(
    path.join(dir, 'gh'),
    `#!/bin/sh\nTABLE='${JSON.stringify(table)}'\nsel="$3"\ncase "$sel" in --*) sel="";; esac\nnode -e 'const t=JSON.parse(process.argv[1]);const r=t[process.argv[2]];if(!r){process.exit(1)}console.log(JSON.stringify(r))' "$TABLE" "$sel"\n`,
    { mode: 0o755 },
  );
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

function guard(command: string): number | null {
  const r = spawnSync('node', [GUARD, 'main, master, production, preproduction*'], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: dir }),
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    encoding: 'utf8',
  });
  return r.status;
}

describe('merge guard', () => {
  it('lets a PR of a cb/* branch into an unprotected base through', () => {
    expect(guard('gh pr merge 12 --squash')).toBe(0);
    expect(guard('gh pr merge --merge 12')).toBe(0);
    expect(guard('gh pr merge')).toBe(0);
    expect(guard('cd x && gh pr merge 12 --delete-branch')).toBe(0);
  });
  it('refuses other branches, protected bases, forks and what it cannot resolve', () => {
    expect(guard('gh pr merge 13')).toBe(2);
    expect(guard('gh pr merge 14')).toBe(2);
    expect(guard('gh pr merge 16')).toBe(2);
    expect(guard('gh pr merge 15')).toBe(2);
    expect(guard('gh pr merge 99')).toBe(2);
    expect(guard('gh pr merge $PR')).toBe(2);
    expect(guard('gh pr merge $(gh pr list)')).toBe(2);
    expect(guard('bash -c "gh pr merge 13"')).toBe(2);
    expect(guard('gh pr merge 12 && gh pr merge 13')).toBe(2);
  });
  it('ignores commands that are not a merge', () => {
    expect(guard('gh pr view 13')).toBe(0);
    expect(guard('gh pr list --search merge')).toBe(0);
    expect(guard('git status')).toBe(0);
  });
  it('the Claude Code rules no longer deny `gh pr merge`, but still deny the API merges', () => {
    const rules = disallowedTools('open_pr', ['main']);
    expect(rules).not.toContain('Bash(gh pr merge)');
    expect(rules).not.toContain('Bash(gh pr merge *)');
    expect(rules).toContain('Bash(gh api*pulls/*/merge*)');
  });
});
