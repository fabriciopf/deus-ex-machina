import type { FetchLike, ProviderModel } from './openrouter.js';

/**
 * Ollama as a Claude Code endpoint (D143). Ollama serves the Anthropic Messages API on its own port
 * (docs.ollama.com/api/anthropic-compatibility): Claude Code talks to it with ANTHROPIC_BASE_URL set
 * to the server and a token Ollama ignores. No login, no key: the server is the person's own machine.
 */

/** The token Ollama's docs set: required by Claude Code, ignored by the local server. */
export const OLLAMA_TOKEN = 'ollama';

export interface OllamaStatus {
  url: string;
  reachable: boolean;
  version: string | null;
  models: (ProviderModel & { size: number | null; parameterSize: string | null })[];
  error: string | null;
}

const TIMEOUT_MS = 3000;

async function getJson(fetchImpl: FetchLike, url: string): Promise<unknown> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { signal: ctl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/** Whether the server answers, its version and the models already pulled (`/api/version`, `/api/tags`). */
export async function ollamaStatus(url: string, fetchImpl: FetchLike = fetch as unknown as FetchLike): Promise<OllamaStatus> {
  const base = url.replace(/\/+$/, '');
  try {
    const version = (await getJson(fetchImpl, `${base}/api/version`)) as { version?: unknown };
    const tags = (await getJson(fetchImpl, `${base}/api/tags`)) as { models?: { name?: unknown; size?: unknown; details?: { parameter_size?: unknown } }[] };
    const models = (tags.models ?? [])
      .filter((m): m is { name: string; size?: unknown; details?: { parameter_size?: unknown } } => typeof m.name === 'string' && !!m.name)
      .map((m) => ({
        id: m.name,
        label: m.name,
        size: typeof m.size === 'number' ? m.size : null,
        parameterSize: typeof m.details?.parameter_size === 'string' ? m.details.parameter_size : null,
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
    return { url: base, reachable: true, version: typeof version.version === 'string' ? version.version : null, models, error: null };
  } catch (err) {
    const e = err as Error;
    const message = e.name === 'AbortError' ? 'o servidor não respondeu em 3 s' : e.message;
    return { url: base, reachable: false, version: null, models: [], error: message };
  }
}
