#!/usr/bin/env node
// The Board's merge lock for agents (card #166). Claude Code runs it as a PreToolUse hook for Bash and
// PowerShell (src/runner/agents.ts, the run's --settings file), with the tool call as JSON on stdin.
//
// Usage: node bin/merge-guard.mjs "<protected branches, comma separated>"
//
// `gh pr merge` is no longer in the agents' deny list; this hook decides case by case. It lets the merge
// through only when the PR's head is a card branch (`cb/*`) of the same repository and its base is not a
// protected branch. Anything it cannot resolve (a variable, `$(…)`, a PR gh cannot find) is refused: the
// hook fails closed. Exit 2 refuses the call and sends stderr to the agent; exit 0 lets it go on.
// `gh api` merges and every push stay denied by the rules (the merge by API has no equivalent check).
import { spawnSync } from 'node:child_process';

const refuse = (why) => {
  process.stderr.write(
    `Deus Ex Machina: \`gh pr merge\` recusado (${why}). Agentes só fazem merge de PR cuja branch é cb/* e cuja base não é protegida; o resto é com o usuário.\n`,
  );
  process.exit(2);
};

let call;
try {
  call = JSON.parse(await new Promise((res) => {
    let s = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => (s += d));
    process.stdin.on('end', () => res(s || '{}'));
  }));
} catch {
  refuse('não consegui ler a chamada');
}

const command = String(call?.tool_input?.command ?? '');
// `gh pr merge`, also as `gh.exe`, with global flags before `pr`, behind a quote, `sh -c` or `&&`.
const MERGE = /(?:^|[\s"'(;&|=\\/])gh(?:\.exe)?["']?(?:\s+-{1,2}[\w-]+(?:[=\s]+(?!pr\b)[^\s-][^\s]*)?)*\s+pr\s+merge\b/g;
if (!MERGE.test(command)) process.exit(0);
MERGE.lastIndex = 0;

const protectedBranches = (process.argv[2] ?? 'main, master, production, preproduction*')
  .split(/[,\s]+/)
  .filter(Boolean);
const isProtected = (b) => protectedBranches.some((p) => (p.endsWith('*') ? b.startsWith(p.slice(0, -1)) : b === p));

// Flags of `gh pr merge` that take a value (the next word is not the PR).
const VALUE_FLAGS = new Set(['-R', '--repo', '-b', '--body', '-F', '--body-file', '-t', '--subject', '-A', '--author-email', '--match-head-commit']);

let m;
while ((m = MERGE.exec(command))) {
  const rest = command.slice(m.index + m[0].length).split(/&&|\|\||[;|\n]/)[0];
  if (/[$`]/.test(rest)) refuse('o comando usa variável ou substituição que não dá para resolver');
  const words = (rest.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/^(["'])(.*)\1$/, '$2').replace(/["')]+$/, ''));
  let selector = null;
  let repo = null;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const eq = w.match(/^(--[\w-]+)=(.*)$/);
    if (eq) {
      if (eq[1] === '--repo') repo = eq[2];
      continue;
    }
    if (w.startsWith('-')) {
      if (VALUE_FLAGS.has(w)) {
        if (w === '-R' || w === '--repo') repo = words[i + 1] ?? null;
        i++;
      }
      continue;
    }
    if (selector === null) selector = w;
  }
  const args = ['pr', 'view'];
  if (selector) args.push(selector);
  if (repo) args.push('--repo', repo);
  args.push('--json', 'headRefName,baseRefName,isCrossRepository,state');
  const r = spawnSync('gh', args, { cwd: call.cwd || process.cwd(), encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) refuse(`não consegui ler o PR${selector ? ` ${selector}` : ' da branch atual'} com gh`);
  let pr;
  try {
    pr = JSON.parse(r.stdout);
  } catch {
    refuse('resposta inesperada do gh');
  }
  if (!/^cb\/[^\s]+$/.test(pr.headRefName)) refuse(`a branch do PR é "${pr.headRefName}", não cb/*`);
  if (pr.isCrossRepository) refuse('o PR vem de um fork');
  if (isProtected(pr.baseRefName)) refuse(`a base "${pr.baseRefName}" é protegida`);
}
process.exit(0);
