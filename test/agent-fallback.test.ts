import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { agentLimit, fallbackList, fallbackState, isLimitError, limitedAgents, limitResetFrom, NOTE_HOLD_MS, pickAgent, swapComment, type PickInput } from '../src/runner/fallback.js';
import { Runner } from '../src/runner/runner.js';
import { buildApp } from '../src/server/app.js';
import { clearOpenRouterKey } from '../src/providers/openrouter.js';
import type { UsageSnapshot } from '../src/shared/domain.js';
import { fallbackText, showRunnerPill } from '../src/ui/runner-label.js';
import { usageRows } from '../src/ui/usage-rows.js';
import { makeContext } from './helpers.js';

// Card #424 comment (D144): with the setting on, a card whose agent is at its limit runs on the first
// alternative agent that is free and set up; the header shows that agent's usage and the footer warns.

const NOW = Date.parse('2026-11-30T15:00:00Z');
const inAnHour = Math.floor(NOW / 1000) + 3600;
const full: UsageSnapshot = { fiveHour: { utilization: 1, resetsAt: inAnHour, status: 'rejected' }, sevenDay: { utilization: 0.4, resetsAt: inAnHour + 86400, status: 'allowed' }, observedAt: new Date(NOW).toISOString() };
const fine: UsageSnapshot = { fiveHour: { utilization: 0.3, resetsAt: inAnHour, status: 'allowed' }, sevenDay: null, observedAt: new Date(NOW).toISOString() };

const input = (over: Partial<PickInput> = {}): PickInput => ({
  now: NOW,
  usage: full,
  agyWindow: null,
  notes: {},
  enabled: true,
  order: ['openrouter', 'ollama'],
  ready: () => true,
  ...over,
});

describe('when an agent is at its limit', () => {
  it('reads Claude Code from the plan windows, only before they reset', () => {
    expect(agentLimit('claude', input())).toMatchObject({ agent: 'claude', until: inAnHour });
    expect(agentLimit('claude', input({ usage: fine }))).toBeNull();
    expect(agentLimit('claude', input({ now: (inAnHour + 1) * 1000 }))).toBeNull();
  });

  it('reads Antigravity from the Google quota window', () => {
    expect(agentLimit('antigravity', input({ agyWindow: { model: 'gemini-3.8-flash-high', utilization: 1, resetsAt: inAnHour, weekly: false } }))).toMatchObject({ until: inAnHour });
    expect(agentLimit('antigravity', input({ agyWindow: { model: 'm', utilization: 0.5, resetsAt: inAnHour, weekly: false } }))).toBeNull();
  });

  it('holds an error note until its reset, or for NOTE_HOLD_MS', () => {
    const at = new Date(NOW - 10 * 60_000).toISOString();
    expect(agentLimit('codex', input({ notes: { codex: { at, message: '429 Too Many Requests', until: null } } }))).not.toBeNull();
    expect(agentLimit('codex', input({ now: NOW + NOTE_HOLD_MS, notes: { codex: { at, message: 'x', until: null } } }))).toBeNull();
    expect(agentLimit('openrouter', input({ notes: { openrouter: { at, message: 'x', until: inAnHour } } }))?.until).toBe(inAnHour);
  });

  it('never for Ollama', () => {
    expect(agentLimit('ollama', input({ notes: { ollama: { at: new Date(NOW).toISOString(), message: 'x', until: inAnHour } } }))).toBeNull();
  });
});

describe('picking the agent of a run', () => {
  it('keeps the card agent while it is free, or when the swap is off', () => {
    expect(pickAgent('claude', input({ usage: fine })).agent).toBe('claude');
    expect(pickAgent('claude', input({ enabled: false })).agent).toBe('claude');
  });

  it('takes the first alternative that is set up and free, in the order of the setting', () => {
    expect(pickAgent('claude', input()).agent).toBe('openrouter');
    expect(pickAgent('claude', input({ ready: (a) => a !== 'openrouter' })).agent).toBe('ollama');
    const at = new Date(NOW).toISOString();
    expect(pickAgent('claude', input({ notes: { openrouter: { at, message: '402', until: null } } })).agent).toBe('ollama');
  });

  it('stays on the limited agent when no alternative is free (the card waits on the limit)', () => {
    const p = pickAgent('claude', input({ ready: () => false }));
    expect(p.agent).toBe('claude');
    expect(p.limit?.agent).toBe('claude');
  });

  it('describes the swap for the footer and the card', () => {
    const fb = fallbackState('claude', input())!;
    expect(fb).toMatchObject({ from: 'claude', to: 'openrouter' });
    expect(fallbackText(fb)).toMatch(/^Claude Code está no limite \(sessão de 5h em 100%\), renova às .+\. O Board está rodando os cards no OpenRouter\.$/);
    expect(fallbackText({ ...fb, to: null })).toMatch(/nenhum agente alternativo está livre e configurado/);
    expect(fallbackState('claude', input({ enabled: false }))).toBeNull();
    expect(fallbackState('claude', input({ usage: fine }))).toBeNull();
    expect(swapComment('claude', 'ollama', fb.limit)).toMatch(/Esta execução roda no Ollama/);
    expect(limitedAgents(input()).map((l) => l.agent)).toEqual(['claude']);
  });

  it('parses the setting and the limit errors', () => {
    expect(fallbackList('ollama, OpenRouter, x, ollama')).toEqual(['ollama', 'openrouter']);
    expect(isLimitError('Claude AI usage limit reached|1764540000')).toBe(true);
    expect(isLimitError("You've hit your limit · resets 3pm")).toBe(true);
    expect(isLimitError('OpenRouter: 402 Insufficient credits')).toBe(true);
    expect(isLimitError('TypeError: cannot read x')).toBe(false);
    expect(limitResetFrom('Claude AI usage limit reached|1764540000')).toBe(1764540000);
    expect(limitResetFrom('no time')).toBeNull();
  });
});

describe('the usage ticker while the alternative agent is in use', () => {
  const base = { running: 0, claudeRunning: 0, defaultAgent: 'claude' as const, antigravity: undefined };
  it('shows the alternative agent instead of the limited default one', () => {
    const fb = fallbackState('claude', input())!;
    const rows = usageRows(full, NOW, { ...base, fallback: fb, openrouter: { running: 0, limit: 2, shown: true, usage: { tokensToday: 1200, runsToday: 2, keyUtilization: 0.5, keyReset: 'monthly' } } });
    expect(rows.map((r) => r.agent)).toEqual(['openrouter', 'openrouter']);
    expect(rows[0]).toMatchObject({ key: 'openrouterKey', value: '50%', pct: 50 });
    expect(rows[1].key).toBe('openrouter');
    // Without the swap, the default agent's plan, as before.
    expect(usageRows(full, NOW, base).map((r) => r.agent)).toEqual(['claude', 'claude']);
    // The pill stays in view while the alternative stands in, even with nothing running.
    expect(showRunnerPill({ running: 0, fallback: fb })).toBe(true);
    expect(showRunnerPill({ running: 0, fallback: { ...fb, to: null } })).toBe(false);
    expect(showRunnerPill({ running: 0 })).toBe(false);
  });

  it('lists an Ollama run with the other runs going', () => {
    const rows = usageRows(full, NOW, { ...base, running: 2, claudeRunning: 1, ollama: { running: 1, limit: 1, shown: true, usage: { tokensToday: 5, runsToday: 1, keyUtilization: null, keyReset: null } } });
    expect(rows.map((r) => r.agent)).toEqual(['claude', 'claude', 'ollama']);
  });
});

describe('a run swapped to the alternative agent', () => {
  const fake = path.resolve('test/fake-claude.mjs');
  const ctx = makeContext({ claudeBin: process.execPath, claudeArgsPrefix: [fake], heartbeatSeconds: 3600, agentFallback: true, fallbackAgents: 'openrouter, ollama', ollamaModel: 'qwen3.5' });
  const logFile = path.join(ctx.home, 'fake-claude.log');
  let app: FastifyInstance;
  let runner: Runner;

  beforeAll(async () => {
    process.env.FAKE_CLAUDE_LOG = logFile;
    clearOpenRouterKey();
    app = await buildApp(ctx, { serveUi: false });
    await app.listen({ port: 0, host: '127.0.0.1' });
    ctx.config.port = (app.server.address() as { port: number }).port;
    runner = new Runner(ctx);
    ctx.runner = runner;
  });

  afterAll(async () => {
    await runner.close();
    await app.close();
  });

  it('runs on Ollama while Claude Code is at its limit, says so on the card, and goes back after the reset', async () => {
    ctx.config.autoSplit = false;
    const reset = Math.floor(Date.now() / 1000) + 3600;
    ctx.service.setSetting('usageSnapshot', { fiveHour: { utilization: 1, resetsAt: reset, status: 'rejected' }, sevenDay: null, observedAt: new Date().toISOString() });
    // OpenRouter is not connected, so the next alternative takes the card.
    expect(runner.fallbackState()).toMatchObject({ from: 'claude', to: 'ollama' });
    const card = ctx.service.createCard({ title: 'Teste', descriptionMd: 'Faça. [fake:success]', owner: 'claude' }, 'user', 'manual');
    ctx.service.moveCard(card.id, { status: 'ready' }, 'user');
    expect(runner.tick()).toBe(1);
    await runner.drain();
    const last = JSON.parse(fs.readFileSync(logFile, 'utf8').trim().split('\n').at(-1)!);
    expect(last).toMatchObject({ baseUrl: 'http://localhost:11434', authToken: 'ollama' });
    const exec = ctx.db.prepare('SELECT agent FROM executions WHERE card_id = ?').get(card.id) as { agent: string };
    expect(exec.agent).toBe('ollama');
    // The card keeps its own agent; the swap is recorded on it.
    expect(ctx.service.getCard(card.id).agent).toBeNull();
    const detail = ctx.service.getCardDetail(card.id);
    expect(detail.comments.some((c) => /Claude Code está no limite.*Esta execução roda no Ollama/s.test(c.bodyMd))).toBe(true);
    // Once the window renews, Claude Code is back.
    ctx.service.setSetting('usageSnapshot', { fiveHour: { utilization: 0.1, resetsAt: reset, status: 'allowed' }, sevenDay: null, observedAt: new Date().toISOString() });
    expect(runner.fallbackState()).toBeNull();
    expect(runner.effectiveAgent({ agent: null }).agent).toBe('claude');
  });

  it('leaves out an Ollama that did not answer the last check', () => {
    ctx.service.setSetting('usageSnapshot', { fiveHour: { utilization: 1, resetsAt: Math.floor(Date.now() / 1000) + 3600, status: 'rejected' }, sevenDay: null, observedAt: new Date().toISOString() });
    (runner as unknown as { ollamaUp: boolean | null }).ollamaUp = false;
    expect(runner.fallbackState()).toMatchObject({ from: 'claude', to: null });
    (runner as unknown as { ollamaUp: boolean | null }).ollamaUp = true;
    expect(runner.fallbackState()).toMatchObject({ to: 'ollama' });
  });
});
