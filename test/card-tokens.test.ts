import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { setLang } from '../src/ui/i18n';
import { compactTokens, tokenBadge } from '../src/ui/token-badge';
import { makeContext } from './helpers.js';

// Card #204 / D105: the card cover shows the tokens of all the card's runs, without the cache (card #200).
// Intl puts a no-break space between the number and "mi"/"mil", which keeps them together on the cover.
const NBSP = String.fromCharCode(160);
const plain = (s: string) => s.split(NBSP).join(' ');

describe('tokens on the card cover', () => {
  afterEach(() => setLang('pt-BR'));

  it('the board sums the tokens of every run of the card, split by agent', () => {
    const ctx = makeContext();
    const never = ctx.service.createCard({ title: 'Nunca rodou' }, 'user', 'manual').id;
    const zero = ctx.service.createCard({ title: 'Rodou sem tokens' }, 'claude', 'manual').id;
    const mixed = ctx.service.createCard({ title: 'Dois agentes' }, 'claude', 'manual').id;
    const insert = ctx.db.prepare('INSERT INTO executions (card_id, started_at, status, agent, tokens_in, tokens_out) VALUES (?, ?, ?, ?, ?, ?)');
    const now = new Date().toISOString();
    insert.run(zero, now, 'error', 'claude', 0, 0);
    insert.run(mixed, now, 'success', null, 1_000_000, 20_000);
    insert.run(mixed, now, 'success', 'claude', 2_000_000, 30_000);
    insert.run(mixed, now, 'running', 'antigravity', 500_000, 5_000);
    const byId = new Map(ctx.service.listCards({}).map((c) => [c.id, c]));
    expect(byId.get(never)!.tokens).toBeNull();
    expect(byId.get(zero)!.tokens).toBeNull();
    expect(byId.get(mixed)!.tokens).toEqual({
      input: 3_500_000,
      output: 55_000,
      runs: 3,
      byAgent: [
        // The input of these runs has the cache in it, so by agent only the output counts.
        { agent: 'claude', input: 0, output: 50_000, runs: 2 },
        { agent: 'antigravity', input: 0, output: 5_000, runs: 1 },
      ],
      // Rows written without the parts (before migration 18): kept apart, never split (D126).
      detail: null,
      undetailed: { input: 3_500_000, output: 55_000, runs: 3 },
    });
  });

  it("the badge of a card with only old runs shows the output alone, marked as not itemized (D105, D126)", () => {
    setLang("pt-BR");
    const one = tokenBadge({ input: 4_180_001, output: 33_551, runs: 1, byAgent: [{ agent: "claude", input: 0, output: 33_551, runs: 1 }], detail: null, undetailed: { input: 4_180_001, output: 33_551, runs: 1 } });
    expect(one!.text).toBe(`33,6${NBSP}mil tokens`);
    expect(one!.title).toBe("Não detalhado: saída 33.551 em 1 execução de antes da separação por tipo (a entrada foi guardada somada ao cache e fica fora).");
    const two = tokenBadge({
      input: 3_500_000,
      output: 55_000,
      runs: 3,
      byAgent: [
        { agent: "claude", input: 0, output: 50_000, runs: 2 },
        { agent: "antigravity", input: 0, output: 5_000, runs: 1 },
      ],
      detail: null,
      undetailed: { input: 3_500_000, output: 55_000, runs: 3 },
    });
    expect(two!.title.split('\n')).toEqual([
      "Não detalhado: saída 55.000 em 3 execuções de antes da separação por tipo (a entrada foi guardada somada ao cache e fica fora).",
      "Claude Code: 50.000 em 2 execuções",
      "Antigravity CLI: 5.000 em 1 execução",
    ]);
    expect(tokenBadge(null)).toBeNull();
    expect(tokenBadge({ input: 0, output: 0, runs: 2, byAgent: [], detail: null, undetailed: null })).toBeNull();
  });

  it('the compact number follows the screen language', () => {
    expect(plain(compactTokens(52_300, 'pt-BR'))).toBe('52,3 mil');
    expect(compactTokens(830, 'pt-BR')).toBe('830');
    expect(compactTokens(4_213_552, 'en')).toBe('4.2M');
    setLang('en');
    expect(tokenBadge({ input: 52_000, output: 52_300, runs: 1, byAgent: [], detail: null, undetailed: { input: 52_000, output: 52_300, runs: 1 } })!.text).toBe('52.3K tokens');
  });

  it('the cover draws the badge, and the board reloads while runs report progress', () => {
    const tile = readFileSync(new URL('../src/ui/CardTile.tsx', import.meta.url), 'utf8');
    expect(tile).toMatch(/const tokens = tokenBadge\(card\.tokens\);/);
    expect(tile).toMatch(/className="badge tokens-badge" title=\{tokens\.title\}/);
    const app = readFileSync(new URL('../src/ui/App.tsx', import.meta.url), 'utf8');
    expect(app).toMatch(/msg\.type === 'execution\.progress'\) \{\s*\/\/[^\n]*\n[^\n]*\n\s*if \(!progressTimer\.current\)/);
    expect(app).toMatch(/void load\(\);\s*\}, PROGRESS_RELOAD_MS\);/);
  });
});
