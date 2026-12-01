import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { boardHome } from '../config.js';

/**
 * OpenRouter as a Claude Code endpoint (D143). The person signs in on openrouter.ai (OAuth with PKCE,
 * the "SSO" of the card): OpenRouter sends a one-time code back to the Board, which trades it for an
 * API key. The key lives in its own file under the Board's home, never in config.json, never in a
 * reply of the API and never in a run's files: only in the environment of the Claude Code process.
 *
 * Flow (openrouter.ai/docs/use-cases/oauth-pkce, read on 2026-11-30):
 *   GET  https://openrouter.ai/auth?callback_url=…&code_challenge=…&code_challenge_method=S256
 *   POST https://openrouter.ai/api/v1/auth/keys {code, code_verifier, code_challenge_method} → {key}
 * A localhost callback is accepted on any port; a hosted one must be https.
 */

export const OPENROUTER_AUTH_URL = 'https://openrouter.ai/auth';
export const OPENROUTER_API = 'https://openrouter.ai/api';
/** What Claude Code gets as ANTHROPIC_BASE_URL: it appends /v1/messages itself (not /api/v1). */
export const OPENROUTER_ANTHROPIC_BASE = OPENROUTER_API;

/** A login started on the settings screen that waits for OpenRouter's callback. */
interface PendingLogin {
  verifier: string;
  expiresAt: number;
}

/** OpenRouter's code expires in 10 minutes; the Board's half of the login does too. */
const LOGIN_TTL_MS = 10 * 60 * 1000;
const pending = new Map<string, PendingLogin>();

export type OpenRouterKeySource = 'oauth' | 'manual' | 'env';

interface StoredKey {
  key: string;
  source: Exclude<OpenRouterKeySource, 'env'>;
  connectedAt: string;
}

export interface OpenRouterStatus {
  connected: boolean;
  source: OpenRouterKeySource | null;
  connectedAt: string | null;
  /** The key's last 4 characters, to tell two keys apart without showing one. */
  hint: string | null;
}

export type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}>;

export function openRouterKeyFile(): string {
  return path.join(boardHome(), 'openrouter.json');
}

function readStored(): StoredKey | null {
  try {
    const raw = JSON.parse(fs.readFileSync(openRouterKeyFile(), 'utf8')) as Partial<StoredKey>;
    return typeof raw.key === 'string' && raw.key ? { key: raw.key, source: raw.source === 'manual' ? 'manual' : 'oauth', connectedAt: String(raw.connectedAt ?? '') } : null;
  } catch {
    return null;
  }
}

/** The key a run uses: the one from the login, else OPENROUTER_API_KEY of the Board's own environment. */
export function openRouterKey(env: NodeJS.ProcessEnv = process.env): { key: string; source: OpenRouterKeySource } | null {
  const stored = readStored();
  if (stored) return { key: stored.key, source: stored.source };
  const fromEnv = env.OPENROUTER_API_KEY?.trim();
  return fromEnv ? { key: fromEnv, source: 'env' } : null;
}

export function openRouterStatus(env: NodeJS.ProcessEnv = process.env): OpenRouterStatus {
  const found = openRouterKey(env);
  if (!found) return { connected: false, source: null, connectedAt: null, hint: null };
  return { connected: true, source: found.source, connectedAt: found.source === 'env' ? null : readStored()?.connectedAt || null, hint: found.key.slice(-4) };
}

/** Saves the key with owner-only permissions (where the file system has them). */
export function saveOpenRouterKey(key: string, source: StoredKey['source'], now = new Date()): void {
  const clean = key.trim();
  if (!/^\S{16,400}$/.test(clean)) throw new Error('Chave do OpenRouter inválida.');
  const file = openRouterKeyFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body: StoredKey = { key: clean, source, connectedAt: now.toISOString() };
  fs.writeFileSync(file, JSON.stringify(body, null, 2) + '\n', { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Windows keeps the user-profile ACL; chmod there only toggles read-only.
  }
}

/** Forgets the Board's key. The key itself stays valid on OpenRouter until revoked at openrouter.ai/settings/keys. */
export function clearOpenRouterKey(): boolean {
  const file = openRouterKeyFile();
  if (!fs.existsSync(file)) return false;
  fs.rmSync(file, { force: true });
  return true;
}

/** PKCE pair: a random verifier and its S256 challenge (base64url of the SHA-256). */
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(48).toString('base64url');
  return { verifier, challenge: pkceChallenge(verifier) };
}

export function pkceChallenge(verifier: string): string {
  return crypto.createHash('sha256').update(verifier).digest('base64url');
}

function prune(now: number): void {
  for (const [state, p] of pending) if (p.expiresAt <= now) pending.delete(state);
}

/**
 * Starts a login: keeps the verifier in memory under a one-time `state` and returns the URL of
 * OpenRouter's consent page. `boardOrigin` is the origin the person's browser reached the Board on;
 * the callback goes back there, with the state in the path so nothing depends on how OpenRouter
 * joins its `code` to a query string.
 */
export function startOpenRouterLogin(boardOrigin: string, now = Date.now()): { url: string; state: string; callbackUrl: string } {
  const origin = boardOrigin.replace(/\/+$/, '');
  if (!/^https?:\/\/[^\s/]+$/.test(origin)) throw new Error('Endereço do Board inválido para o retorno do OpenRouter.');
  prune(now);
  const state = crypto.randomBytes(24).toString('base64url');
  const { verifier, challenge } = pkcePair();
  pending.set(state, { verifier, expiresAt: now + LOGIN_TTL_MS });
  const callbackUrl = `${origin}/api/providers/openrouter/callback/${state}`;
  const url = new URL(OPENROUTER_AUTH_URL);
  url.searchParams.set('callback_url', callbackUrl);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('key_label', 'Deus Ex Machina');
  return { url: url.toString(), state, callbackUrl };
}

/** Whether a login with this state is waiting (tests and the callback page). */
export function hasPendingLogin(state: string, now = Date.now()): boolean {
  prune(now);
  return pending.has(state);
}

/**
 * Finishes a login: trades OpenRouter's code for a key and saves it. The state is spent on the first
 * attempt, right or wrong, so a code cannot be replayed against the same verifier.
 */
export async function finishOpenRouterLogin(state: string, code: string, fetchImpl: FetchLike = fetch as unknown as FetchLike, now = Date.now()): Promise<OpenRouterStatus> {
  prune(now);
  const login = pending.get(state);
  pending.delete(state);
  if (!login) throw new Error('Este login expirou ou já foi usado. Comece de novo em Configurações → OpenRouter.');
  if (!code) throw new Error('O OpenRouter não devolveu o código de autorização.');
  const res = await fetchImpl(`${OPENROUTER_API}/v1/auth/keys`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, code_verifier: login.verifier, code_challenge_method: 'S256' }),
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 300);
    throw new Error(`O OpenRouter recusou o código (HTTP ${res.status})${detail ? `: ${detail}` : ''}.`);
  }
  const body = (await res.json()) as { key?: unknown };
  if (typeof body.key !== 'string' || !body.key) throw new Error('O OpenRouter respondeu sem a chave.');
  saveOpenRouterKey(body.key, 'oauth', new Date(now));
  return openRouterStatus({});
}

export interface ProviderModel {
  id: string;
  label: string;
}

/**
 * Models the connected key reaches: `GET /api/v1/models/user` (the public `/models` lists everything,
 * including what the account's provider policy blocks).
 */
export async function listOpenRouterModels(fetchImpl: FetchLike = fetch as unknown as FetchLike, env: NodeJS.ProcessEnv = process.env): Promise<ProviderModel[]> {
  const found = openRouterKey(env);
  if (!found) throw new Error('Conecte o OpenRouter primeiro.');
  const res = await fetchImpl(`${OPENROUTER_API}/v1/models/user?limit=1000`, { headers: { Authorization: `Bearer ${found.key}` } });
  if (!res.ok) throw new Error(`O OpenRouter não listou os modelos (HTTP ${res.status}).`);
  const body = (await res.json()) as { data?: { id?: unknown; name?: unknown }[] };
  return (body.data ?? [])
    .filter((m): m is { id: string; name?: unknown } => typeof m.id === 'string' && !!m.id)
    .map((m) => ({ id: m.id, label: typeof m.name === 'string' && m.name ? m.name : m.id }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** The key's own limit, from `GET /api/v1/key` (D144): share used and when it renews. */
export interface OpenRouterKeyUsage {
  keyUtilization: number | null;
  keyReset: string | null;
}

export async function readOpenRouterKeyUsage(fetchImpl: FetchLike = fetch as unknown as FetchLike, env: NodeJS.ProcessEnv = process.env): Promise<OpenRouterKeyUsage | null> {
  const found = openRouterKey(env);
  if (!found) return null;
  const res = await fetchImpl(`${OPENROUTER_API}/v1/key`, { headers: { Authorization: `Bearer ${found.key}` } });
  if (!res.ok) return null;
  const data = ((await res.json()) as { data?: { limit?: unknown; limit_remaining?: unknown; limit_reset?: unknown } }).data ?? {};
  const limit = typeof data.limit === 'number' && data.limit > 0 ? data.limit : null;
  const remaining = typeof data.limit_remaining === 'number' ? data.limit_remaining : null;
  return {
    keyUtilization: limit !== null && remaining !== null ? Math.min(1, Math.max(0, 1 - remaining / limit)) : null,
    keyReset: typeof data.limit_reset === 'string' && data.limit_reset ? data.limit_reset : null,
  };
}

/** Reads the key's limit at most every `minMs`, and keeps the last reading for the header. */
export class OpenRouterUsageTracker {
  private last: OpenRouterKeyUsage | null = null;
  private readAt = 0;
  private busy = false;
  constructor(
    private readonly fetchImpl: FetchLike = fetch as unknown as FetchLike,
    private readonly minMs = 5 * 60 * 1000,
  ) {}
  get(): OpenRouterKeyUsage | null {
    return this.last;
  }
  /** Starts a reading when the last one is older than `minMs`; `onChange` runs when it lands. */
  maybeRefresh(onChange: () => void, now = Date.now()): void {
    if (this.busy || now - this.readAt < this.minMs) return;
    this.busy = true;
    this.readAt = now;
    readOpenRouterKeyUsage(this.fetchImpl)
      .then((u) => {
        this.last = u;
        onChange();
      })
      .catch(() => undefined)
      .finally(() => {
        this.busy = false;
      });
  }
}

/** A small HTML page for the end of the login, in the tab OpenRouter sent back to the Board. */
export function callbackPage(ok: boolean, message: string): string {
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
  const title = ok ? 'OpenRouter conectado' : 'OpenRouter não conectado';
  return `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>body{font:15px/1.5 system-ui,sans-serif;margin:0;padding:48px 16px;background:#f6f6f4;color:#1d1d1b}@media(prefers-color-scheme:dark){body{background:#1b1b1a;color:#ececea}}main{max-width:480px;margin:0 auto}h1{font-size:20px}a{color:inherit}</style>
</head><body><main><h1>${title}</h1><p>${esc(message)}</p><p><a href="/">Voltar ao Board</a></p></main>
<script>try{new BroadcastChannel('dexm-providers').postMessage({provider:'openrouter',ok:${ok}})}catch(e){}${ok ? "setTimeout(function(){window.close()},1500)" : ''}</script>
</body></html>`;
}
