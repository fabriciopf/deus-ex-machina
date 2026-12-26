import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ContractError, expandValue, loadContract, parseContract, scriptEnv } from '../src/project/contract.js';
import { tempDir } from './helpers.js';

const SAMPLE = `# .dexm/project.yml
setup:   scripts/dexm/setup.sh      # worktree criado
check:   "scripts/dexm/check.sh --ci"
preview: scripts/dexm/preview.sh
teardown: 'scripts/dexm/teardown.sh'
preview_slots: 2
env:                                # variáveis
  CARD_ID: "{card.id}"
  PORT_OFFSET: "{card.slot * 10}"
  LABEL: "card #{card.id}"
`;

describe('.dexm/project.yml (card #121)', () => {
  it('reads the scripts, the slots and the env, with comments and quotes', () => {
    const c = parseContract(SAMPLE);
    expect(c.setup).toBe('scripts/dexm/setup.sh');
    expect(c.check).toBe('scripts/dexm/check.sh --ci');
    expect(c.teardown).toBe('scripts/dexm/teardown.sh');
    expect(c.ship).toBeNull();
    expect(c.preview_slots).toBe(2);
    expect(c.check_timeout).toBe(30);
    expect(c.env).toEqual({ CARD_ID: '{card.id}', PORT_OFFSET: '{card.slot * 10}', LABEL: 'card #{card.id}' });
  });

  it('defaults: one preview slot, nothing to run', () => {
    const c = parseContract('check: npm test\n');
    expect(c.preview_slots).toBe(1);
    expect(c.setup).toBeNull();
    expect(c.env).toEqual({});
  });

  it('refuses unknown keys, bad slots and indentation outside env', () => {
    expect(() => parseContract('chek: npm test\n')).toThrow(ContractError);
    expect(() => parseContract('preview_slots: 0\n')).toThrow(/preview_slots/);
    expect(() => parseContract('setup:\n  a: b\n')).toThrow(/sem valor/);
    expect(() => parseContract('check: x\n  A: b\n')).toThrow(/recuadas/);
    expect(() => parseContract('- check\n')).toThrow(/chave: valor/);
  });

  it('expands placeholders and simple arithmetic; unknown ones are an error', () => {
    const vars = { cardId: 104, worktree: '/w', branch: 'cb/104-x', slot: 2 };
    expect(expandValue('{card.id}', vars)).toBe('104');
    expect(expandValue('{card.slot * 10}', vars)).toBe('20');
    expect(expandValue('{card.id + 1000}', vars)).toBe('1104');
    expect(expandValue('{card.branch}@{worktree}', vars)).toBe('cb/104-x@/w');
    expect(() => expandValue('{card.nome}', vars)).toThrow(/não sei expandir/);
  });

  it('every script gets CARD_ID, WORKTREE, BRANCH and SLOT, over the env of the file', () => {
    const env = scriptEnv(parseContract(SAMPLE), { cardId: 7, worktree: '/w', branch: 'cb/7-a', slot: 1 });
    expect(env).toMatchObject({ CARD_ID: '7', WORKTREE: '/w', BRANCH: 'cb/7-a', SLOT: '1', PORT_OFFSET: '10', LABEL: 'card #7' });
  });

  it('a checkout without the file has no contract', () => {
    const dir = tempDir('dexm-contract-');
    expect(loadContract(dir)).toBeNull();
    fs.mkdirSync(path.join(dir, '.dexm'));
    fs.writeFileSync(path.join(dir, '.dexm', 'project.yml'), 'check: true\n');
    expect(loadContract(dir)?.check).toBe('true');
  });
});
