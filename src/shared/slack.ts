// Slack conversations waiting for the user, in the warnings strip at the foot of the window (D146).
// Pure helpers shared by the server and the UI.

/** Where the newest message was: a DM between two, a group DM, or a channel (comment on card #351). */
export type SlackKind = 'dm' | 'group' | 'channel';

/** One conversation whose newest message is from someone else, or a mention in a channel. */
export interface SlackItem {
  kind: SlackKind;
  /** Who sent the newest message. */
  from: string;
  /** "DM", "grupo com Ana, Bia" or "#canal", as the model read it. */
  where: string;
  /** ISO 8601 of the newest message. */
  at: string;
  /** What it is about, a few words written by the model. */
  topic: string;
  /** Slack channel id of the conversation and `ts` of the newest message, when the model gave them: they tie the item to the reactions read on it. */
  channel?: string;
  ts?: string;
}

export interface SlackState {
  /** false = no Slack connector in Claude Code (or no read yet): the strip shows nothing. */
  available: boolean;
  items: SlackItem[];
  /** Last successful read, ISO. */
  checkedAt: string | null;
}

/** Caps that keep a confused answer from flooding the strip. */
export const SLACK_MAX_ITEMS = 10;
const MAX_TOPIC = 80;
const MAX_NAME = 60;

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);

/**
 * Reads the model's final answer ({"items":[{from, where, at, topic}]}, maybe inside a ```json fence
 * or after some words) into items, newest first. Items without sender or a valid date are dropped.
 * Returns null when there is no JSON object with an `items` array: the read failed.
 */
export function parseSlackAnswer(text: string): SlackItem[] | null {
  if (typeof text !== 'string') return null;
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  const list = (obj as { items?: unknown })?.items;
  if (!Array.isArray(list)) return null;
  const out: SlackItem[] = [];
  for (const raw of list as any[]) {
    if (!raw || typeof raw !== 'object') continue;
    const from = typeof raw.from === 'string' ? raw.from.trim() : '';
    const at = typeof raw.at === 'string' ? raw.at.trim() : '';
    if (!from || Number.isNaN(Date.parse(at))) continue;
    const where = typeof raw.where === 'string' && raw.where.trim() ? raw.where.trim() : 'DM';
    const topic = typeof raw.topic === 'string' ? raw.topic.trim() : '';
    const item: SlackItem = { kind: slackKind(raw.kind, where), from: clip(from, MAX_NAME), where: clip(where, MAX_NAME), at, topic: clip(topic, MAX_TOPIC) };
    if (typeof raw.channel === 'string' && raw.channel.trim()) item.channel = raw.channel.trim();
    if (typeof raw.ts === 'string' && raw.ts.trim()) item.ts = raw.ts.trim();
    out.push(item);
  }
  return out.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, SLACK_MAX_ITEMS);
}

/** Key of a message for the reactions guard: channel id and `ts`. */
export const reactionKey = (channel: string, ts: string) => `${channel.trim()}/${ts.trim()}`;

/**
 * An emoji of the user on the newest message counts as answered (comment on card #351). The model is told
 * to drop those; this drops them again by what the reactions tool really returned, so a slip of the model
 * does not show a conversation the user already acknowledged.
 */
export function dropReacted<T extends { channel?: string; ts?: string }>(items: T[], reacted: Set<string>): T[] {
  return items.filter((i) => !(i.channel && i.ts && reacted.has(reactionKey(i.channel, i.ts))));
}

/** The kind the model gave, or the one its `where` shows ("#canal" = channel, "grupo …" = group). */
export function slackKind(kind: unknown, where: string): SlackKind {
  const k = typeof kind === 'string' ? kind.trim().toLowerCase() : '';
  if (k === 'canal' || k === 'channel') return 'channel';
  if (k === 'grupo' || k === 'group') return 'group';
  if (k === 'dm') return 'dm';
  if (where.startsWith('#')) return 'channel';
  return /^(grupo|group)/i.test(where) ? 'group' : 'dm';
}

/** Newest message time, ms; 0 without items. The UI keeps it to dismiss the strip until something newer arrives. */
export function newestAt(items: { at: string }[]): number {
  return items.reduce((m, i) => Math.max(m, Date.parse(i.at) || 0), 0);
}

/** Items newer than what the viewer dismissed. */
export function pendingSlack<T extends { at: string }>(items: T[], dismissedAt: number): T[] {
  return items.filter((i) => Date.parse(i.at) > dismissedAt);
}
