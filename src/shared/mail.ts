// Unread e-mails in the same foot notice as Slack (D146, comment on card #351). Pure helpers.

/** One unread thread of the inbox. */
export interface MailItem {
  /** Display name of the sender of its newest message (or the address). */
  from: string;
  /** ISO 8601 of that message. */
  at: string;
  subject: string;
  /** Opens the thread in Gmail; https only. */
  link: string;
}

export interface MailState {
  /** false = no Gmail connector in Claude Code (or no read yet): nothing shows. */
  available: boolean;
  /** Newest first, capped. */
  items: MailItem[];
  /** Unread threads counted (up to one page). */
  total: number;
  /** There are more unread threads than the page counted ("50+"). */
  more: boolean;
  checkedAt: string | null;
}

/** Query of the read: unread threads in the inbox. */
export const MAIL_QUERY = 'is:unread in:inbox';
export const MAIL_PAGE = 50;
const MAX_ITEMS = 10;
const INBOX = 'https://mail.google.com/mail/u/0/#inbox';

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);

/**
 * "Ana Souza <ana@x.com>" → "Ana Souza"; "ana@x.com" → "ana@x.com"; the display names win when they have the
 * address, as a map or as the connector's list of `{ displayName, emailAddress }` (get_message, 2026-12-02).
 */
export function senderName(sender: unknown, names?: unknown): string {
  const raw = typeof sender === 'string' ? sender.trim() : typeof (sender as any)?.email === 'string' ? (sender as any).name || (sender as any).email : '';
  const m = /^"?([^"<]*?)"?\s*<([^>]+)>$/.exec(raw);
  const email = (m ? m[2] : raw).trim();
  let fromMap = '';
  if (Array.isArray(names)) {
    const hit = names.find((n: any) => typeof n?.emailAddress === 'string' && n.emailAddress.toLowerCase() === email.toLowerCase());
    fromMap = typeof hit?.displayName === 'string' ? hit.displayName.trim() : '';
  } else if (names && typeof names === 'object') {
    const v = (names as Record<string, unknown>)[email];
    fromMap = typeof v === 'string' ? v.trim() : '';
  }
  return fromMap || (m && m[1].trim()) || email;
}

const GMAIL_ID = /^[0-9a-f]{12,16}$/i;
const YEAR_2004 = Date.UTC(2004, 0, 1);

/**
 * The time a Gmail message or thread id carries: its hex value shifted 20 bits is the epoch in ms. The
 * connector's search_threads leaves out `date` and `viewUrl` in every view (measured 2026-12-02); the id
 * gave 10:29:07 for a message whose get_message `date` was 10:29:06.
 */
export function idDate(id: unknown, now = Date.now()): string | null {
  if (typeof id !== 'string' || !GMAIL_ID.test(id)) return null;
  const ms = Number(BigInt('0x' + id) >> 20n);
  return ms > YEAR_2004 && ms < now + 86_400_000 ? new Date(ms).toISOString() : null;
}

function dateIso(v: unknown): string | null {
  if (typeof v === 'number' && Number.isFinite(v)) return new Date(v > 1e12 ? v : v * 1000).toISOString();
  if (typeof v !== 'string' || !v.trim()) return null;
  if (/^\d+$/.test(v)) return dateIso(Number(v));
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

/**
 * Reads the raw answer of the Gmail connector's `search_threads`: `threads[].messages[]` with `id`, `sender`
 * and `subject`, `nextPageToken` when there is more. Its description also promises `date`, `viewUrl` and
 * `labelIds`, which the real answer leaves out (2026-12-02): then the time comes from the id and the link
 * is built from the thread id.
 * Returns null when it is not that shape: the read failed.
 */
export function parseMailThreads(raw: unknown): Omit<MailState, 'available' | 'checkedAt'> | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, any>;
  // "An empty JSON object {} represents zero matching items, not an error."
  const threads: any[] = Array.isArray(r.threads) ? r.threads : Object.keys(r).length === 0 ? [] : (null as any);
  if (!threads) return null;
  const items: MailItem[] = [];
  for (const th of threads) {
    const msgs: any[] = Array.isArray(th?.messages) ? th.messages : [];
    const unread = msgs.filter((m) => !Array.isArray(m?.labelIds) || m.labelIds.includes('UNREAD'));
    const when = (m: any) => dateIso(m?.date) ?? idDate(m?.id);
    const last = (unread.length ? unread : msgs).reduce<any>((a, m) => (!a || (Date.parse(when(m) ?? '') || 0) >= (Date.parse(when(a) ?? '') || 0) ? m : a), null);
    const at = when(last) ?? idDate(th?.id);
    if (!last || !at) continue;
    const threadId = [th?.id, last?.threadId].find((v) => typeof v === 'string' && GMAIL_ID.test(v));
    const link = [th?.viewUrl, last?.viewUrl].find((u) => typeof u === 'string' && u.startsWith('https://')) ?? (threadId ? `https://mail.google.com/mail/u/0/#all/${threadId}` : INBOX);
    const subject = typeof last.subject === 'string' && last.subject.trim() ? last.subject.trim() : typeof th?.subject === 'string' ? th.subject.trim() : '';
    items.push({ from: clip(senderName(last.sender, last.addressDisplayNames ?? th?.addressDisplayNames) || '?', 60), at, subject: clip(subject || '(sem assunto)', 90), link });
  }
  items.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return { items: items.slice(0, MAX_ITEMS), total: threads.length, more: typeof r.nextPageToken === 'string' && r.nextPageToken.length > 0 };
}
