import fs from 'node:fs';
import path from 'node:path';

/**
 * The project contract (card #121): `.dexm/project.yml`, versioned in the card's repository, says how
 * to set up, check, preview, ship and tear down a card's work. The Board only calls the commands; it
 * does not know whether the project is Android, web or Node. A repository without the file works as
 * before: no command runs.
 */
export const CONTRACT_FILE = path.join('.dexm', 'project.yml');

/** Folder, inside the worktree, whose files the `check` leaves for the card (screenshots, video). */
export const ATTACHMENTS_DIR = path.join('build', 'dexm');

export const SCRIPT_KINDS = ['setup', 'check', 'preview', 'ship', 'teardown', 'preview_stop'] as const;
export type ScriptKind = (typeof SCRIPT_KINDS)[number];

export interface ProjectContract {
  /** Commands, run with `sh -c` from the worktree root; absent = that step does nothing. */
  setup: string | null;
  check: string | null;
  preview: string | null;
  ship: string | null;
  teardown: string | null;
  /** Optional: stops a card's preview when another one takes its slot (a long-running preview is also killed). */
  preview_stop: string | null;
  /** How many previews may stay up at once (default 1). */
  preview_slots: number;
  /** Minutes the `check` may take before the Board stops it (default 30). */
  check_timeout: number;
  /** Extra variables for every script; values may use {card.id}, {card.slot}, {card.slot * 10}… */
  env: Record<string, string>;
  /** Where the file was read from. */
  file: string;
}

export class ContractError extends Error {}

const DEFAULTS = { preview_slots: 1, check_timeout: 30 };

/** Strips a trailing `# comment` that is not inside quotes. */
function stripComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function scalar(raw: string): string {
  const v = raw.trim();
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
    const inner = v.slice(1, -1);
    return v.startsWith('"') ? inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\') : inner.replace(/''/g, "'");
  }
  return v;
}

/**
 * Reads the subset of YAML the contract uses: top-level `key: value` pairs and one nested map (`env:`
 * followed by indented `NAME: value` lines). Comments and quotes are understood; lists, anchors and
 * multi-line strings are not (a script that needs more belongs in a file under scripts/).
 */
export function parseContract(text: string, file = CONTRACT_FILE): ProjectContract {
  const top: Record<string, string> = {};
  const env: Record<string, string> = {};
  let inMap: string | null = null;
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  lines.forEach((rawLine, i) => {
    const line = stripComment(rawLine).replace(/\s+$/, '');
    if (!line.trim()) return;
    const indented = /^\s/.test(line);
    const m = /^\s*([A-Za-z_][\w.-]*)\s*:(?:\s+(.*))?$/.exec(line);
    if (!m) throw new ContractError(`${file}, linha ${i + 1}: esperava "chave: valor" (${rawLine.trim()}).`);
    const [, key, value = ''] = m;
    if (indented) {
      if (inMap !== 'env') throw new ContractError(`${file}, linha ${i + 1}: só "env" aceita chaves recuadas.`);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new ContractError(`${file}, linha ${i + 1}: "${key}" não é um nome de variável de ambiente.`);
      env[key] = scalar(value);
      return;
    }
    inMap = null;
    if (!value.trim()) {
      if (key !== 'env') throw new ContractError(`${file}, linha ${i + 1}: "${key}" sem valor.`);
      inMap = 'env';
      return;
    }
    top[key] = scalar(value);
  });

  const known = new Set<string>([...SCRIPT_KINDS, 'preview_slots', 'check_timeout', 'env']);
  const unknown = Object.keys(top).filter((k) => !known.has(k));
  if (unknown.length) throw new ContractError(`${file}: chave desconhecida ${unknown.map((k) => `"${k}"`).join(', ')}.`);

  const positive = (key: 'preview_slots' | 'check_timeout'): number => {
    if (top[key] === undefined) return DEFAULTS[key];
    const n = Number(top[key]);
    if (!Number.isInteger(n) || n < 1) throw new ContractError(`${file}: "${key}" deve ser um inteiro maior que zero.`);
    return n;
  };
  const cmd = (k: ScriptKind) => (top[k] && top[k].trim() ? top[k].trim() : null);
  return {
    setup: cmd('setup'),
    check: cmd('check'),
    preview: cmd('preview'),
    ship: cmd('ship'),
    teardown: cmd('teardown'),
    preview_stop: cmd('preview_stop'),
    preview_slots: positive('preview_slots'),
    check_timeout: positive('check_timeout'),
    env,
    file,
  };
}

/** The contract of a checkout (worktree or main checkout), or null when it has none. Throws ContractError when it is invalid. */
export function loadContract(dir: string | null | undefined): ProjectContract | null {
  if (!dir) return null;
  const file = path.join(dir, CONTRACT_FILE);
  if (!fs.existsSync(file)) return null;
  return parseContract(fs.readFileSync(file, 'utf8'), file);
}

/** The variables every script gets. */
export interface ScriptVars {
  cardId: number;
  worktree: string;
  branch: string;
  /** The preview slot the card holds; 0 when it holds none. */
  slot: number;
}

/**
 * Expands `{card.id}`, `{card.slot}`, `{card.branch}`, `{worktree}` and simple arithmetic with an
 * integer (`{card.slot * 10}`, `{card.id + 1000}`). An unknown placeholder is an error, so a typo does
 * not reach the script as a literal.
 */
export function expandValue(value: string, vars: ScriptVars): string {
  const base: Record<string, string | number> = {
    'card.id': vars.cardId,
    'card.slot': vars.slot,
    'card.branch': vars.branch,
    worktree: vars.worktree,
  };
  return value.replace(/\{([^{}]+)\}/g, (whole, expr: string) => {
    const m = /^\s*([\w.]+)\s*(?:([*+-])\s*(-?\d+)\s*)?$/.exec(expr);
    if (!m || !(m[1] in base)) throw new ContractError(`Valor "${value}" do env: não sei expandir ${whole}.`);
    const v = base[m[1]];
    if (!m[2]) return String(v);
    if (typeof v !== 'number') throw new ContractError(`Valor "${value}" do env: ${m[1]} não é número.`);
    const k = Number(m[3]);
    return String(m[2] === '*' ? v * k : m[2] === '+' ? v + k : v - k);
  });
}

/** The environment of a script: the contract's `env`, expanded, plus CARD_ID, WORKTREE, BRANCH and SLOT (these win). */
export function scriptEnv(contract: Pick<ProjectContract, 'env'>, vars: ScriptVars): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(contract.env)) out[k] = expandValue(v, vars);
  out.CARD_ID = String(vars.cardId);
  out.WORKTREE = vars.worktree;
  out.BRANCH = vars.branch;
  out.SLOT = String(vars.slot);
  return out;
}
