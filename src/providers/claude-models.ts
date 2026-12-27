import type { FetchLike, ProviderModel } from './openrouter.js';

/**
 * Discovery of Claude models (card #169). The settings and the card used to offer only the fixed
 * MODEL_OPTIONS, so each new model (Opus 5.6…) needed a code change. Now the Board asks, in order:
 *  1. the Anthropic API (`/v1/models`), when ANTHROPIC_API_KEY is in the Board's environment;
 *  2. the public models page of the docs, which needs no key (Claude Code signs in by OAuth, with no key to use).
 * The result is cached, and any failure gives an empty list: the fixed list keeps working offline.
 */

const API_URL = 'https://api.anthropic.com/v1/models?limit=100';
const DOCS_URL = 'https://platform.claude.com/docs/en/about-claude/models/overview';
const TIMEOUT_MS = 5000;
export const CACHE_MS = 6 * 60 * 60 * 1000;
/** Failures are retried sooner than successes. */
const FAILURE_CACHE_MS = 10 * 60 * 1000;

const FAMILY = '(?:opus|sonnet|haiku|fable)';
/** `claude-opus-5-6`, not a dated snapshot (`claude-opus-4-1-20250805`) nor a `-latest` alias. */
const ID_RE = new RegExp(`\\bclaude-${FAMILY}-\\d+(?:-\\d+)?(?![\\w-]*\\d{8})\\b(?!-)`, 'g');

/** `claude-opus-5-6` → `Opus 5.6`. */
export function claudeModelLabel(id: string): string {
  const m = /^claude-(\w+)-(\d+)(?:-(\d+))?$/.exec(id);
  if (!m) return id;
  return `${m[1]![0]!.toUpperCase()}${m[1]!.slice(1)} ${m[2]}${m[3] ? '.' + m[3] : ''}`;
}

function rank(id: string): [number, number] {
  const m = /-(\d+)(?:-(\d+))?$/.exec(id);
  return [Number(m?.[1] ?? 0), Number(m?.[2] ?? 0)];
}

/** Newest first; same version: opus, sonnet, haiku, fable order is kept by the family name. */
function sortModels(models: ProviderModel[]): ProviderModel[] {
  return [...models].sort((a, b) => {
    const [a1, a2] = rank(a.id);
    const [b1, b2] = rank(b.id);
    return b1 - a1 || b2 - a2 || a.id.localeCompare(b.id);
  });
}

/** The docs list retired models too: keep the newest few of each family so the picker stays short. */
const PER_FAMILY = 3;
function newestPerFamily(models: ProviderModel[]): ProviderModel[] {
  const seen = new Map<string, number>();
  return sortModels(models).filter((m) => {
    const fam = /^claude-(\w+)-/.exec(m.id)?.[1] ?? m.id;
    const n = (seen.get(fam) ?? 0) + 1;
    seen.set(fam, n);
    return n <= PER_FAMILY;
  });
}

/** Model ids found in a page of text, deduplicated. */
export function extractClaudeModelIds(text: string): string[] {
  return [...new Set(text.match(ID_RE) ?? [])];
}

async function get(fetchImpl: FetchLike, url: string, headers: Record<string, string> = {}): Promise<{ json(): Promise<unknown>; text(): Promise<string> }> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { headers, signal: ctl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchClaudeModels(apiKey: string | undefined, fetchImpl: FetchLike = fetch as unknown as FetchLike): Promise<ProviderModel[]> {
  if (apiKey) {
    try {
      const body = (await (await get(fetchImpl, API_URL, { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' })).json()) as {
        data?: { id?: unknown; display_name?: unknown }[];
      };
      const models = (body.data ?? [])
        .filter((m): m is { id: string; display_name?: unknown } => typeof m.id === 'string' && /^claude-/.test(m.id))
        // Dated snapshots are listed too; the Board offers the plain id of each model.
        .filter((m) => !/\d{8}$/.test(m.id))
        .map((m) => ({ id: m.id, label: typeof m.display_name === 'string' && m.display_name ? m.display_name : claudeModelLabel(m.id) }));
      if (models.length > 0) return newestPerFamily(models);
    } catch {
      /* a bad key or no network: try the docs */
    }
  }
  const text = await (await get(fetchImpl, DOCS_URL)).text();
  return newestPerFamily(extractClaudeModelIds(text).map((id) => ({ id, label: claudeModelLabel(id) })));
}

let cache: { at: number; ttl: number; models: ProviderModel[] } | null = null;

/** Cached discovery; never throws. */
export async function listClaudeModels(opts: { force?: boolean; apiKey?: string; fetchImpl?: FetchLike; now?: number } = {}): Promise<ProviderModel[]> {
  const now = opts.now ?? Date.now();
  if (!opts.force && cache && now - cache.at < cache.ttl) return cache.models;
  try {
    const models = await fetchClaudeModels(opts.apiKey ?? process.env.ANTHROPIC_API_KEY, opts.fetchImpl);
    cache = { at: now, ttl: models.length > 0 ? CACHE_MS : FAILURE_CACHE_MS, models };
    return models;
  } catch {
    cache = { at: now, ttl: FAILURE_CACHE_MS, models: cache?.models ?? [] };
    return cache.models;
  }
}

export function resetClaudeModelsCache(): void {
  cache = null;
}
