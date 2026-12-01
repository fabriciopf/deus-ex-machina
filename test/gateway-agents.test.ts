import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { DEFAULT_CONFIG, saveConfig } from '../src/config.js';
import { agentReady, buildLaunch, gatewayEnv, LaunchError, resolveEffort, resolveModel, type LaunchInput } from '../src/runner/agents.js';
import { Runner } from '../src/runner/runner.js';
import { buildApp } from '../src/server/app.js';
import { runnerState } from '../src/service/runner-state.js';
import {
  clearOpenRouterKey,
  finishOpenRouterLogin,
  hasPendingLogin,
  listOpenRouterModels,
  openRouterKey,
  openRouterKeyFile,
  openRouterStatus,
  pkceChallenge,
  readOpenRouterKeyUsage,
  saveOpenRouterKey,
  startOpenRouterLogin,
  type FetchLike,
} from '../src/providers/openrouter.js';
import { ollamaStatus } from '../src/providers/ollama.js';
import { agentLabel, isValidModelId, modelFitsAgent, resumeCommand, runLane, type Card } from '../src/shared/domain.js';
import { makeContext } from './helpers.js';

// Card #424 (D143): OpenRouter, signed in by OAuth, and a local Ollama run cards as Claude Code
// pointed at their Anthropic-compatible endpoints.

// A placeholder, not a key: nothing shaped like a real credential lives in the code (card #426).
const KEY = 'fake-openrouter-key-for-tests';

/** A fetch that answers from a table of URL prefixes and records the calls. */
function fakeFetch(routes: Record<string, { status?: number; body: unknown }>): FetchLike & { calls: { url: string; init?: { method?: string; headers?: Record<string, string>; body?: string } }[] } {
  const calls: { url: string; init?: { method?: string; headers?: Record<string, string>; body?: string } }[] = [];
  const fn = (async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
    calls.push({ url, init });
    const hit = Object.entries(routes).find(([prefix]) => url.startsWith(prefix));
    if (!hit) throw new Error(`connect ECONNREFUSED ${url}`);
    const { status = 200, body } = hit[1];
    return { ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) };
  }) as FetchLike & { calls: typeof calls };
  fn.calls = calls;
  return fn;
}

function launchInput(overrides: Partial<LaunchInput> & { card?: Partial<Card> } = {}): LaunchInput {
  const ctx = makeContext();
  const runDir = path.join(ctx.home, 'runs', '1');
  fs.mkdirSync(runDir, { recursive: true });
  const { card, ...rest } = overrides;
  return {
    config: { ...DEFAULT_CONFIG, ollamaModel: 'qwen3.5' },
    card: { id: 7, agent: null, model: null, effort: null, maxTurns: null, permissionMode: null, dangerousAllowed: false, plugins: null, ...card } as unknown as Card,
    executionId: 1,
    runDir,
    boardUrl: 'http://127.0.0.1:4317',
    cwd: ctx.home,
    systemPrompt: 'regras',
    userPrompt: 'faça',
    resumeId: null,
    sessionId: '00000000-0000-0000-0000-000000000001',
    sessionName: null,
    addDirs: [],
    pluginInventory: { installed: [] } as never,
    env: {},
    ...rest,
  };
}

describe('OpenRouter and Ollama as agents', () => {
  it('have their own lane and label, and resume in Claude Code', () => {
    expect(runLane('openrouter')).toBe('openrouter');
    expect(runLane('ollama')).toBe('ollama');
    expect(agentLabel('openrouter')).toBe('OpenRouter');
    expect(resumeCommand('ollama', 'abc')).toBe('claude --resume abc');
  });

  it('take only the models of their family', () => {
    expect(isValidModelId('~anthropic/claude-opus-latest[1m]')).toBe(true);
    expect(isValidModelId('@preset/claude-code')).toBe(true);
    expect(modelFitsAgent('anthropic/claude-opus-5.5', 'openrouter')).toBe(true);
    expect(modelFitsAgent('~anthropic/claude-sonnet-latest[1m]', 'openrouter')).toBe(true);
    expect(modelFitsAgent('claude-opus-5-5', 'openrouter')).toBe(false);
    expect(modelFitsAgent('anthropic/claude-opus-5.5', 'claude')).toBe(false);
    expect(modelFitsAgent('anthropic/claude-opus-5.5', 'codex')).toBe(false);
    expect(modelFitsAgent('qwen3.5', 'ollama')).toBe(true);
    expect(modelFitsAgent('gpt-oss:20b', 'ollama')).toBe(true);
    expect(modelFitsAgent('claude-opus-5-5', 'ollama')).toBe(false);
    expect(modelFitsAgent('gpt-6.2-sol', 'ollama')).toBe(false);
    const config = { ...DEFAULT_CONFIG, ollamaModel: 'qwen3.5' };
    expect(resolveModel({ model: 'claude-opus-5-5' }, config, 'ollama')).toBe('qwen3.5');
    expect(resolveModel({ model: null }, config, 'openrouter')).toBe(DEFAULT_CONFIG.openrouterModel);
  });

  it('pass only the effort the card asks for', () => {
    expect(resolveEffort({ effort: null }, DEFAULT_CONFIG, 'openrouter')).toBeNull();
    expect(resolveEffort({ effort: 'low' }, DEFAULT_CONFIG, 'ollama')).toBe('low');
  });

  it('settings validate the new fields', () => {
    const ctx = makeContext();
    expect(saveConfig(ctx.config, { ollamaUrl: ' http://localhost:11434/ ', ollamaConcurrency: '2' as never, openrouterConcurrency: '∞' as never })).toMatchObject({
      ollamaUrl: 'http://localhost:11434',
      ollamaConcurrency: 2,
      openrouterConcurrency: 'unlimited',
    });
    expect(() => saveConfig(ctx.config, { ollamaUrl: 'localhost:11434' })).toThrow(/ollamaUrl/);
    expect(() => saveConfig(ctx.config, { ollamaConcurrency: 'auto' as never })).toThrow(/Ollama/);
    expect(saveConfig(ctx.config, { fallbackAgents: 'OpenRouter;ollama  claude' }).fallbackAgents).toBe('openrouter, ollama, claude');
    expect(() => saveConfig(ctx.config, { fallbackAgents: 'openrouter, gpt' })).toThrow(/gpt/);
    expect(saveConfig(ctx.config, { openrouterModel: '~anthropic/claude-opus-latest[1m]' }).openrouterModel).toBe('~anthropic/claude-opus-latest[1m]');
  });
});

describe('the launch of a gateway run', () => {
  beforeEach(() => clearOpenRouterKey());

  it('points Claude Code at OpenRouter with the stored key, an empty API key and the model on every alias', () => {
    const input = launchInput({ card: { agent: 'openrouter' } });
    saveOpenRouterKey(KEY, 'oauth');
    const launch = buildLaunch('openrouter', input);
    expect(launch.agent).toBe('openrouter');
    expect(launch.bin).toBe(DEFAULT_CONFIG.claudeBin);
    expect(launch.env).toMatchObject({
      ANTHROPIC_BASE_URL: 'https://openrouter.ai/api',
      ANTHROPIC_AUTH_TOKEN: KEY,
      ANTHROPIC_API_KEY: '',
      ANTHROPIC_DEFAULT_OPUS_MODEL: DEFAULT_CONFIG.openrouterModel,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: DEFAULT_CONFIG.openrouterModel,
      CLAUDE_CODE_SUBAGENT_MODEL: DEFAULT_CONFIG.openrouterModel,
    });
    expect(launch.args).toContain('--model');
    expect(launch.args[launch.args.indexOf('--model') + 1]).toBe(DEFAULT_CONFIG.openrouterModel);
    expect(launch.unsetEnv).toContain('CLAUDE_CODE_OAUTH_TOKEN');
    // The key goes only through the environment: no file of the run carries it.
    for (const file of fs.readdirSync(input.runDir)) expect(fs.readFileSync(path.join(input.runDir, file), 'utf8')).not.toContain(KEY);
    expect(launch.args.join(' ')).not.toContain(KEY);
  });

  it('uses the fast model for the Haiku class when set', () => {
    saveOpenRouterKey(KEY, 'manual');
    const env = gatewayEnv('openrouter', { ...DEFAULT_CONFIG, openrouterFastModel: '~anthropic/claude-haiku-latest' }, 'anthropic/claude-opus-5.5', {});
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('~anthropic/claude-haiku-latest');
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('anthropic/claude-opus-5.5');
  });

  it('falls back to OPENROUTER_API_KEY of the Board, and refuses to start with no key', () => {
    expect(() => buildLaunch('openrouter', launchInput({ card: { agent: 'openrouter' } }))).toThrow(LaunchError);
    const launch = buildLaunch('openrouter', launchInput({ card: { agent: 'openrouter' }, env: { OPENROUTER_API_KEY: KEY } }));
    expect(launch.env.ANTHROPIC_AUTH_TOKEN).toBe(KEY);
  });

  it('points Claude Code at the local Ollama with its ignored token', () => {
    const launch = buildLaunch('ollama', launchInput({ card: { agent: 'ollama' }, config: { ...DEFAULT_CONFIG, ollamaUrl: 'http://127.0.0.1:11500', ollamaModel: 'qwen3.5' } }));
    expect(launch.env).toMatchObject({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:11500', ANTHROPIC_AUTH_TOKEN: 'ollama', ANTHROPIC_API_KEY: '', ANTHROPIC_MODEL: 'qwen3.5' });
    expect(launch.model).toBe('qwen3.5');
    expect(() => buildLaunch('ollama', launchInput({ card: { agent: 'ollama' }, config: { ...DEFAULT_CONFIG, ollamaModel: '' } }))).toThrow(/modelo do Ollama/);
  });

  it('leaves a Claude Code run untouched', () => {
    const launch = buildLaunch('claude', launchInput());
    expect(launch.env).not.toHaveProperty('ANTHROPIC_BASE_URL');
    expect(launch.unsetEnv).toEqual(['CLAUDECODE']);
  });

  it('says which gateway is ready to take a card', () => {
    const config = { ...DEFAULT_CONFIG, ollamaModel: '' };
    expect(agentReady('openrouter', config, {})).toBe(false);
    expect(agentReady('ollama', config, {})).toBe(false);
    saveOpenRouterKey(KEY, 'oauth');
    expect(agentReady('openrouter', config, {})).toBe(true);
    expect(agentReady('ollama', { ...config, ollamaModel: 'qwen3.5' }, {})).toBe(true);
    expect(agentReady('codex', config, {})).toBe(true);
  });
});

describe('OpenRouter login (OAuth with PKCE)', () => {
  beforeEach(() => {
    makeContext();
    clearOpenRouterKey();
  });

  it('computes the S256 challenge of RFC 7636', () => {
    expect(pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });

  it('sends the person to openrouter.ai with a callback that carries a one-time state', () => {
    const { url, state, callbackUrl } = startOpenRouterLogin('http://localhost:4317');
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe('https://openrouter.ai/auth');
    expect(u.searchParams.get('callback_url')).toBe(callbackUrl);
    expect(callbackUrl).toBe(`http://localhost:4317/api/providers/openrouter/callback/${state}`);
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    expect(u.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(hasPendingLogin(state)).toBe(true);
    expect(() => startOpenRouterLogin('javascript:alert(1)')).toThrow();
  });

  it('trades the code for a key, saves it apart from config.json, and spends the state', async () => {
    const { state, url } = startOpenRouterLogin('http://localhost:4317');
    const challenge = new URL(url).searchParams.get('code_challenge');
    const fetch = fakeFetch({ 'https://openrouter.ai/api/v1/auth/keys': { body: { key: KEY } } });
    const status = await finishOpenRouterLogin(state, 'the-code', fetch);
    expect(status).toMatchObject({ connected: true, source: 'oauth', hint: KEY.slice(-4) });
    const sent = JSON.parse(fetch.calls[0].init!.body!);
    expect(sent).toMatchObject({ code: 'the-code', code_challenge_method: 'S256' });
    expect(pkceChallenge(sent.code_verifier)).toBe(challenge);
    expect(openRouterKey({})).toEqual({ key: KEY, source: 'oauth' });
    expect(path.basename(openRouterKeyFile())).toBe('openrouter.json');
    // The same state again: refused, the key is not traded twice.
    await expect(finishOpenRouterLogin(state, 'the-code', fetch)).rejects.toThrow(/expirou ou já foi usado/);
    expect(fetch.calls).toHaveLength(1);
  });

  it('reports a refused code and saves nothing', async () => {
    const { state } = startOpenRouterLogin('http://localhost:4317');
    const fetch = fakeFetch({ 'https://openrouter.ai/api/v1/auth/keys': { status: 403, body: { error: 'Invalid code or code_verifier' } } });
    await expect(finishOpenRouterLogin(state, 'bad', fetch)).rejects.toThrow(/HTTP 403/);
    expect(openRouterStatus({}).connected).toBe(false);
  });

  it('expires a login after 10 minutes', async () => {
    const t0 = Date.now();
    const { state } = startOpenRouterLogin('http://localhost:4317', t0);
    expect(hasPendingLogin(state, t0 + 11 * 60_000)).toBe(false);
  });

  it('lists the models the key reaches and reads the key limit', async () => {
    saveOpenRouterKey(KEY, 'oauth');
    const fetch = fakeFetch({
      'https://openrouter.ai/api/v1/models/user': { body: { data: [{ id: 'z/model', name: 'Z' }, { id: 'anthropic/claude-opus-5.5', name: 'Claude Opus 5.5' }, { name: 'no id' }] } },
      'https://openrouter.ai/api/v1/key': { body: { data: { limit: 100, limit_remaining: 25, limit_reset: 'monthly' } } },
    });
    expect(await listOpenRouterModels(fetch, {})).toEqual([
      { id: 'anthropic/claude-opus-5.5', label: 'Claude Opus 5.5' },
      { id: 'z/model', label: 'Z' },
    ]);
    expect(fetch.calls[0].init!.headers!.Authorization).toBe(`Bearer ${KEY}`);
    expect(await readOpenRouterKeyUsage(fetch, {})).toEqual({ keyUtilization: 0.75, keyReset: 'monthly' });
  });
});

describe('Ollama status', () => {
  it('reads the version and the pulled models', async () => {
    const fetch = fakeFetch({
      'http://localhost:11434/api/version': { body: { version: '0.30.1' } },
      'http://localhost:11434/api/tags': { body: { models: [{ name: 'qwen3.5', size: 10, details: { parameter_size: '27B' } }, { name: 'gemma4' }] } },
    });
    const s = await ollamaStatus('http://localhost:11434/', fetch);
    expect(s).toMatchObject({ reachable: true, version: '0.30.1', error: null });
    expect(s.models.map((m) => m.id)).toEqual(['gemma4', 'qwen3.5']);
    expect(s.models[1]).toMatchObject({ parameterSize: '27B', size: 10 });
  });

  it('says when the server does not answer', async () => {
    const s = await ollamaStatus('http://localhost:11434', fakeFetch({}));
    expect(s.reachable).toBe(false);
    expect(s.error).toMatch(/ECONNREFUSED/);
  });
});

describe('the REST API of the providers', () => {
  const ctx = makeContext();
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await buildApp(ctx, { serveUi: false });
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => clearOpenRouterKey());

  it('never returns the key: only whether there is one and its last 4 characters', async () => {
    saveOpenRouterKey(KEY, 'manual');
    const status = await app.inject({ method: 'GET', url: '/api/providers/openrouter' });
    expect(status.json()).toMatchObject({ connected: true, source: 'manual', hint: KEY.slice(-4) });
    expect(status.body).not.toContain(KEY);
    const config = await app.inject({ method: 'GET', url: '/api/config' });
    expect(config.body).not.toContain(KEY);
    const del = await app.inject({ method: 'DELETE', url: '/api/providers/openrouter' });
    expect(del.json().connected).toBe(false);
    expect(fs.existsSync(openRouterKeyFile())).toBe(false);
  });

  it('starts the login on localhost even when the Board was reached on 127.0.0.1', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/providers/openrouter/login', headers: { host: '127.0.0.1:4317', 'content-type': 'application/json' }, payload: {} });
    expect(res.statusCode).toBe(200);
    expect(res.json().callbackUrl).toMatch(/^http:\/\/localhost:4317\/api\/providers\/openrouter\/callback\/[A-Za-z0-9_-]+$/);
  });

  it('answers the callback with a page, and refuses an unknown state', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/providers/openrouter/callback/nope?code=x' });
    expect(res.statusCode).toBe(400);
    expect(res.headers['content-type']).toMatch(/text\/html/);
    expect(res.body).toContain('OpenRouter não conectado');
  });

  it('saves a pasted key and refuses a malformed one', async () => {
    const bad = await app.inject({ method: 'PUT', url: '/api/providers/openrouter/key', headers: { 'content-type': 'application/json' }, payload: { key: 'short' } });
    expect(bad.statusCode).toBe(400);
    const ok = await app.inject({ method: 'PUT', url: '/api/providers/openrouter/key', headers: { 'content-type': 'application/json' }, payload: { key: KEY } });
    expect(ok.json()).toMatchObject({ connected: true, source: 'manual' });
  });
});

describe('runner state of the gateway lanes', () => {
  it('counts each lane against its own fixed limit and shows the queued ones', () => {
    const ctx = makeContext();
    const card = ctx.service.createCard({ title: 'x', owner: 'claude', agent: 'ollama' } as never, 'user', 'manual');
    ctx.service.moveCard(card.id, { status: 'ready' }, 'user');
    ctx.db.prepare("INSERT INTO executions (card_id, started_at, status, agent, tokens_in, tokens_out) VALUES (?, ?, 'running', 'openrouter', 100, 20)").run(card.id, new Date().toISOString());
    const state = runnerState(ctx.db, false, { mode: 'fixed', limit: 2, reason: '' }, { defaultAgent: 'claude', antigravityConcurrency: 2, codexConcurrency: 2, openrouterConcurrency: 3, ollamaConcurrency: 1 });
    expect(state.running).toBe(1);
    expect(state.openrouter).toMatchObject({ running: 1, limit: 3, shown: true, usage: { tokensToday: 120, runsToday: 1 } });
    expect(state.ollama).toMatchObject({ running: 0, limit: 1, shown: true });
  });
});

describe('a spawned OpenRouter run', () => {
  const fake = path.resolve('test/fake-claude.mjs');
  const ctx = makeContext({ claudeBin: process.execPath, claudeArgsPrefix: [fake], heartbeatSeconds: 3600 });
  const logFile = path.join(ctx.home, 'fake-claude.log');
  let app: FastifyInstance;
  let runner: Runner;

  beforeAll(async () => {
    process.env.FAKE_CLAUDE_LOG = logFile;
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

  it('reaches Claude Code with the OpenRouter endpoint and records the agent', async () => {
    saveOpenRouterKey(KEY, 'oauth');
    ctx.config.autoSplit = false;
    const card = ctx.service.createCard({ title: 'Teste', descriptionMd: 'Faça. [fake:success]', owner: 'claude', agent: 'openrouter' } as never, 'user', 'manual');
    ctx.service.moveCard(card.id, { status: 'ready' }, 'user');
    expect(runner.tick()).toBe(1);
    await runner.drain();
    const last = JSON.parse(fs.readFileSync(logFile, 'utf8').trim().split('\n').at(-1)!);
    expect(last).toMatchObject({ baseUrl: 'https://openrouter.ai/api', authToken: KEY, apiKey: '', opusModel: DEFAULT_CONFIG.openrouterModel });
    const exec = ctx.db.prepare('SELECT agent, model FROM executions WHERE card_id = ?').get(card.id) as { agent: string; model: string };
    expect(exec).toEqual({ agent: 'openrouter', model: DEFAULT_CONFIG.openrouterModel });
  });

  it('ends with a clear message when OpenRouter is not connected', async () => {
    clearOpenRouterKey();
    const card = ctx.service.createCard({ title: 'Sem chave', descriptionMd: 'Faça. [fake:success]', owner: 'claude', agent: 'openrouter' } as never, 'user', 'manual');
    ctx.service.moveCard(card.id, { status: 'ready' }, 'user');
    expect(runner.tick()).toBe(1);
    await runner.drain();
    const exec = ctx.db.prepare('SELECT status, error_md FROM executions WHERE card_id = ?').get(card.id) as { status: string; error_md: string };
    expect(exec.status).toBe('error');
    expect(exec.error_md).toMatch(/OpenRouter não está conectado/);
    expect(ctx.service.getCard(card.id).status).toBe('waiting_user');
  });
});
