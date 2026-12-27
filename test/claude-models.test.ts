import { beforeEach, describe, expect, it } from 'vitest';
import { claudeModelLabel, extractClaudeModelIds, fetchClaudeModels, listClaudeModels, resetClaudeModelsCache } from '../src/providers/claude-models.js';
import type { FetchLike } from '../src/providers/openrouter.js';

// Card #169: new Claude models show up without a code change.

const ok = (body: unknown, text = ''): ReturnType<FetchLike> => Promise.resolve({ ok: true, status: 200, json: async () => body, text: async () => text });

describe('claude model discovery', () => {
  beforeEach(() => resetClaudeModelsCache());

  it('labels ids', () => {
    expect(claudeModelLabel('claude-opus-5-6')).toBe('Opus 5.6');
    expect(claudeModelLabel('claude-fable-5')).toBe('Fable 5');
  });

  it('extracts plain ids and skips dated snapshots', () => {
    const ids = extractClaudeModelIds('claude-opus-5-6 and claude-opus-5-5, claude-opus-4-1-20250805, claude-sonnet-5-5 claude-opus-5-6');
    expect(ids).toEqual(['claude-opus-5-6', 'claude-opus-5-5', 'claude-sonnet-5-5']);
  });

  it('uses the API when there is a key, newest first', async () => {
    const f: FetchLike = (url, init) => {
      expect(url).toContain('api.anthropic.com');
      expect(init?.headers?.['x-api-key']).toBe('k');
      return ok({ data: [{ id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5' }, { id: 'claude-opus-5-6', display_name: 'Claude Opus 5.6' }, { id: 'claude-opus-5-6-20261201' }] });
    };
    const models = await fetchClaudeModels('k', f);
    expect(models.map((m) => m.id)).toEqual(['claude-opus-5-6', 'claude-opus-5-5']);
    expect(models[0]!.label).toBe('Claude Opus 5.6');
  });

  it('falls back to the docs page without a key or when the API fails', async () => {
    const f: FetchLike = (url) => (url.includes('api.anthropic.com') ? Promise.reject(new Error('x')) : ok(null, '<code>claude-opus-5-6</code><code>claude-haiku-5-5</code>'));
    expect((await fetchClaudeModels('k', f)).map((m) => m.id)).toEqual(['claude-opus-5-6', 'claude-haiku-5-5']);
    expect((await fetchClaudeModels(undefined, f)).map((m) => m.id)).toEqual(['claude-opus-5-6', 'claude-haiku-5-5']);
  });

  it('caches, and gives an empty list offline', async () => {
    let calls = 0;
    const f: FetchLike = () => (calls++, ok(null, 'claude-opus-5-6'));
    await listClaudeModels({ fetchImpl: f, apiKey: '' });
    await listClaudeModels({ fetchImpl: f, apiKey: '' });
    expect(calls).toBe(1);
    resetClaudeModelsCache();
    const down: FetchLike = () => Promise.reject(new Error('offline'));
    expect(await listClaudeModels({ fetchImpl: down, apiKey: '' })).toEqual([]);
  });
});

describe('claude model list size', () => {
  it('keeps the newest three of each family', async () => {
    const text = 'claude-opus-4-5 claude-opus-4-6 claude-opus-4-7 claude-opus-4-8 claude-opus-5-5 claude-opus-5-6 claude-haiku-4-5';
    const ids = (await fetchClaudeModels(undefined, () => ok(null, text))).map((m) => m.id);
    expect(ids).toEqual(['claude-opus-5-6', 'claude-opus-5-5', 'claude-opus-4-8', 'claude-haiku-4-5']);
  });
});
