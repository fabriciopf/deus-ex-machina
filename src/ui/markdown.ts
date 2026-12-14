import DOMPurify from 'dompurify';
import { Marked, type MarkedExtension, type TokenizerAndRendererExtension, type Tokens } from 'marked';
import { cardHref } from './card-url';

/**
 * What the card texts turn into links besides URLs (card #309): Jira keys, GitHub references,
 * other cards (#N) and local paths. Set by the card modal from the config.
 */
export interface LinkContext {
  /** Jira site, e.g. https://acme.atlassian.net; '' = Jira keys stay as text. */
  jiraBaseUrl?: string;
  /** Project keys that link (PROD, STAYS2); empty = any key outside NOT_JIRA_KEYS. */
  jiraProjectKeys?: string[];
}

let linkContext: LinkContext = {};

export function setLinkContext(next: LinkContext): void {
  linkContext = { ...next };
}

/**
 * Issue and PR numbers of the open card's links (GitHub /pull/N or /issues/N): a bare #N with one of
 * these numbers is that PR, not card N (card #309, "#1005" in card #373). Set by the card modal
 * from the card's links, apart from setLinkContext, which the config load overwrites.
 */
let numberedLinks = new Map<number, string>();

const GITHUB_NUMBERED = /^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/(?:pull|issues)\/(\d+)(?:[/?#]|$)/i;
/** owner/repo of a GitHub URL, anywhere in a text. */
const GITHUB_REPO_URL = /https?:\/\/github\.com\/([A-Za-z0-9][\w.-]*)\/([A-Za-z0-9][\w.-]*?)(?:\.git)?(?=[/?#\s)\]>"'`]|$)/gi;

/** PR and issue numbers of a list of links; a number two repos share maps to '' (ambiguous). */
function numbered(urls: string[]): Map<number, string> {
  const next = new Map<number, { repo: string; url: string }>();
  for (const raw of urls) {
    const url = raw?.trim() ?? '';
    const m = GITHUB_NUMBERED.exec(url);
    if (!m) continue;
    const n = Number(m[3]);
    const repo = `${m[1]}/${m[2]}`.toLowerCase();
    const seen = next.get(n);
    // Two repos with the same number leave #N ambiguous; the same PR twice (/pull/7, /pull/7/files) is still one.
    next.set(n, seen && seen.repo !== repo ? { repo: '', url: '' } : (seen ?? { repo, url }));
  }
  return new Map([...next].filter(([, v]) => v.url).map(([n, v]) => [n, v.url]));
}

/** Repository name (lower case) to owner/repo, from GitHub URLs; a name two owners share maps to ''. */
function addRepos(into: Map<string, string>, texts: string[]): Map<string, string> {
  for (const text of texts) {
    for (const m of (text ?? '').matchAll(GITHUB_REPO_URL)) {
      const name = m[2]!.toLowerCase();
      const full = `${m[1]}/${m[2]}`;
      const seen = into.get(name);
      into.set(name, seen !== undefined && seen.toLowerCase() !== full.toLowerCase() ? '' : full);
    }
  }
  return into;
}

/** Repositories of the open card's links, which win over the rest of the Board. */
let cardRepos = new Map<string, string>();
/** owner/repo of the open card when it has only one (its GitHub links, else its Repositories field). */
let cardRepository = '';

/**
 * The open card's links and, optionally, the names of its Repositories field (hdb, ignite): a PR #N
 * with no repository in the text falls back to the card's only repository (card #449).
 */
export function setCardLinks(urls: string[], repositoryNames: string[] = []): void {
  numberedLinks = numbered(urls);
  cardRepos = addRepos(new Map(), urls);
  const fromLinks = [...new Set([...cardRepos.values()].filter(Boolean))];
  const fromField = [...new Set(repositoryNames.map((name) => repoOf(name)).filter((r): r is string => !!r))];
  const only = fromLinks.length ? fromLinks : fromField;
  cardRepository = only.length === 1 ? only[0]! : '';
}

/**
 * What the whole Board tells about the references (card #449): the highest card number, so that a
 * #N above it is a PR and not a card, and the GitHub links of every card, which give the owner of a
 * short reference (ignite#866 is stays-net/ignite#866) and the PR of a #N only one repository has.
 */
let highestCardId = 0;
let boardRepos = new Map<string, string>();
let boardNumbered = new Map<number, string>();

export function setBoardRefs(input: { highestCardId?: number; links?: string[] }): void {
  highestCardId = input.highestCardId ?? 0;
  boardRepos = addRepos(new Map(), input.links ?? []);
  boardNumbered = numbered(input.links ?? []);
}

/** Repositories named by GitHub URLs in the text being rendered (reset by markdownToHtml). */
let textRepos = new Map<string, string>();

/** owner/repo of a short reference's repository, or null when no link names it (or two owners do). */
function repoOf(name: string): string | null {
  const key = name.toLowerCase();
  for (const map of [cardRepos, textRepos, boardRepos]) {
    const full = map.get(key);
    if (full !== undefined) return full || null;
  }
  return null;
}

const githubIssue = (repo: string, n: number | string) => `https://github.com/${repo}/issues/${n}`;

/** Prefixes that look like a Jira key but are standards (UTF-8, ISO-8601, SHA-256, CVE-2024-...); a key starts with two letters, so H2-2026 and Q3-2026 stay text. */
const NOT_JIRA_KEYS = new Set(['UTF', 'ISO', 'SHA', 'MD', 'RFC', 'CVE', 'ES', 'HTTP', 'TLS', 'SSL', 'IEC', 'IEEE', 'ECMA', 'WCAG', 'COVID', 'PEP']);

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** Trailing characters that end a sentence, not a path or a URL. */
const trimTrailing = (s: string) => s.replace(/[.,;:!?'")\]}>]+$/, '');

/** Absolute path written in prose: Windows drive (C:\ or C:/) or home (~/). Stops at a blank. */
const ABS_PATH_TEXT = /^(?:[A-Za-z]:[\\/]|~[\\/])[^\s<>"`|*?]*/;
/** file:// URL, which the browser will not open from an http page. */
const FILE_URL = /^file:\/\/[^\s<>"`]+/i;
const GITHUB_REF = /^([A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*)#(\d+)(?![\w-])/;
const JIRA_KEY = /^([A-Z]{2}[A-Z0-9]{0,8})-([1-9]\d{0,6})(?![\w-])/;
const CARD_REF = /^#(\d{1,6})(?![\w-])/;
/** Repository and number without the owner (ignite#866), as the agents write a PR (card #449). */
const SHORT_REF = /^([A-Za-z][\w.-]*)#(\d+)(?![\w-])/;
/** The Board's own address for a card (a link the agents add: dexm://card/316). */
const BOARD_CARD_URL = /^dexm:\/\/card\/(\d{1,6})(?![\w-])/i;

/** Where a reference may start: not glued to a word, a path or an entity before it. */
const START =
  /(?<![\w&/\\.#-])(?:[A-Za-z]:[\\/]|~[\\/]|file:\/\/|dexm:\/\/card\/\d|[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*#\d|[A-Za-z][\w.-]*#\d|[A-Z][A-Z0-9]{0,9}-[1-9]|#\d)/i;

/** A #N right after these words is a PR or an issue, never a card ("PR #866", "pull request #12"). */
const PR_WORD = /(?:^|[^\p{L}\p{N}_])(?:PRs?|pull\s+requests?|MRs?|merge\s+requests?|issues?)\s*$/iu;
/** A #N right after these words is a card, even with a PR repository in the sentence ("card #428"). */
const CARD_WORD = /(?:^|[^\p{L}\p{N}_])(?:cards?|cart[a\u00e3]o|cart[o\u00f5]es|tarefas?)\s*$/iu;

/** A code span that holds a path: absolute (drive, ~, /x/...) or relative with a file extension or a final slash. */
export function codePath(text: string): string | null {
  const s = text.trim();
  if (!s || /[\n<>"|*?]/.test(s)) return null;
  // Absolute: Windows drive, home, file:// or Git Bash (/c/Users/...); a blank inside is part of the name.
  if (/^(?:[A-Za-z]:[\\/]|~[\\/]|file:\/\/|\/[a-z]\/)/i.test(s)) return s;
  if (/\s/.test(s)) return null;
  // Relative: a file with an extension (and an optional :line:col) or a folder with a final slash.
  // "and/or" and "PR/issue" stay text.
  const rel = /^(?:\.{1,2}[\\/])?(?:[\p{L}\p{N}_.@-]+[\\/])*(?:[\p{L}\p{N}_@-][\p{L}\p{N}_.@-]*\.[A-Za-z0-9]{1,8}(?::\d+(?::\d+)?)?)?$/u;
  // A bare name (package.json, Node.js) has no folder to tell it from a word: it stays text.
  if (!/[\\/]/.test(s) || !rel.test(s) || /^[a-z][a-z0-9+.-]*:/i.test(s)) return null;
  return /[\\/]$/.test(s) || /\.[A-Za-z0-9]{1,8}(?::\d+(?::\d+)?)?$/.test(s) ? s : null;
}

/** Turns an href into a local path when it points at the disk (C:\..., file://, ~/), else null. */
export function hrefPath(href: string): string | null {
  let h = href;
  try {
    h = decodeURI(href);
  } catch {
    // keep it as written
  }
  if (/^file:\/\//i.test(h)) return h;
  if (/^[A-Za-z]:[\\/]/.test(h) || /^~[\\/]/.test(h)) return h;
  return null;
}

/** Where a link of the card's Links field goes: a URL, a local path or another card (card #449). */
export interface LinkTarget {
  href?: string;
  path?: string;
  cardId?: number;
}

/**
 * Target of a link the card keeps (kind pr, jira, file or url), written the way people and agents
 * write it: a URL, owner/repo#N, ignite#N, a Jira key, a path, dexm://card/N or "card #N".
 */
export function linkTarget(kind: string, value: string): LinkTarget | null {
  const v = (value ?? '').trim();
  if (!v) return null;
  let m = BOARD_CARD_URL.exec(v);
  if (m && m[0].length === v.length) return { cardId: Number(m[1]) };
  if (/^https?:\/\//i.test(v)) return { href: v };
  const path = hrefPath(v);
  if (path || kind === 'file') return { path: path ?? v };
  if ((m = /^(?:([A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*)|([A-Za-z][\w.-]*))?#(\d+)$/.exec(v))) {
    const n = Number(m[3]);
    const repo = m[1] ?? (m[2] ? repoOf(m[2]) : null);
    if (repo) return { href: githubIssue(repo, n) };
    if (m[1] || m[2]) return null;
    // A bare #N: the PR of that number when the link says it is a PR, else the card.
    if (kind !== 'pr') return { cardId: n };
    const href = numberedLinks.get(n) ?? boardNumbered.get(n);
    return href ? { href } : null;
  }
  if ((m = /^(?:cards?|cart[a\u00e3]o)\s*#?(\d{1,6})$/iu.exec(v))) return { cardId: Number(m[1]) };
  const base = linkContext.jiraBaseUrl?.replace(/\/+$/, '');
  if (base && JIRA_KEY.test(v) && JIRA_KEY.exec(v)![0].length === v.length) return { href: `${base}/browse/${v}` };
  if (/^www\.[^\s]+\.[^\s]+$/i.test(v)) return { href: `https://${v}` };
  return null;
}

const localLink = (path: string, inner: string) =>
  `<a href="#" class="local-path" data-local-path="${escapeHtml(path)}" title="${escapeHtml(path)}">${inner}</a>`;

// A real address, so Ctrl-click, the middle button and "open in new tab" take the card to another tab (card #576).
const cardLink = (id: number, inner: string) => `<a href="${cardHref(id)}" class="card-ref" data-card-id="${id}">${inner}</a>`;

interface RefToken extends Tokens.Generic {
  type: 'autoref';
  raw: string;
  text: string;
  href?: string;
  path?: string;
  cardId?: number;
  /** A reference to a GitHub repository (owner/repo#N, ignite#N): owner/repo, or '' when unknown. */
  repo?: string;
}

function jiraAllowed(key: string): boolean {
  const keys = linkContext.jiraProjectKeys ?? [];
  return keys.length ? keys.includes(key) : !NOT_JIRA_KEYS.has(key);
}

const autoref: TokenizerAndRendererExtension = {
  name: 'autoref',
  level: 'inline',
  start(src: string) {
    const m = START.exec(src);
    return m ? m.index : undefined;
  },
  tokenizer(src: string): RefToken | undefined {
    if ((this as any).lexer?.state?.inLink) return undefined;
    let m = FILE_URL.exec(src) ?? ABS_PATH_TEXT.exec(src);
    if (m) {
      const raw = trimTrailing(m[0]);
      if (raw.length > 3) return { type: 'autoref', raw, text: raw, path: raw };
    }
    if ((m = BOARD_CARD_URL.exec(src))) return { type: 'autoref', raw: m[0], text: m[0], cardId: Number(m[1]) };
    if ((m = GITHUB_REF.exec(src))) {
      return { type: 'autoref', raw: m[0], text: m[0], href: githubIssue(m[1]!, m[2]!), repo: m[1]! };
    }
    // ignite#866: the owner comes from a GitHub link of the card or the Board; without one it stays text.
    if ((m = SHORT_REF.exec(src))) {
      const repo = repoOf(m[1]!);
      return repo
        ? { type: 'autoref', raw: m[0], text: m[0], href: githubIssue(repo, m[2]!), repo }
        : { type: 'autoref', raw: m[0], text: m[0], repo: '' };
    }
    const base = linkContext.jiraBaseUrl?.replace(/\/+$/, '');
    if (base && (m = JIRA_KEY.exec(src)) && jiraAllowed(m[1]!)) {
      return { type: 'autoref', raw: m[0], text: m[0], href: `${base}/browse/${m[0]}` };
    }
    if ((m = CARD_REF.exec(src))) {
      const pr = numberedLinks.get(Number(m[1]));
      return pr ? { type: 'autoref', raw: m[0], text: m[0], href: pr } : { type: 'autoref', raw: m[0], text: m[0], cardId: Number(m[1]) };
    }
    // A key-shaped word that is not a key (UTF-8, GOV-04) is consumed whole: left to the text
    // tokenizer, it would give up one letter and "TF-8" would then match.
    if ((m = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+/.exec(src))) return { type: 'autoref', raw: m[0], text: m[0] };
    return undefined;
  },
  renderer(token) {
    const t = token as RefToken;
    if (t.path) return localLink(t.path, escapeHtml(t.text));
    if (t.cardId) return cardLink(t.cardId, escapeHtml(t.text));
    if (!t.href) return escapeHtml(t.text);
    return `<a href="${escapeHtml(t.href ?? '#')}">${escapeHtml(t.text)}</a>`;
  },
};

/** Code spans inside a link's text stay plain code, or the page would nest one link in another. */
function markLinkChildren(tokens: Tokens.Generic[] | undefined): void {
  for (const tok of tokens ?? []) {
    if (tok.type === 'codespan') (tok as any).inLink = true;
    markLinkChildren(tok.tokens as Tokens.Generic[] | undefined);
  }
}

/** Blocks that start a new context for the #N decision: a PR named in one paragraph does not reach the next. */
const CONTEXT_BLOCKS = new Set(['paragraph', 'heading', 'list_item', 'blockquote', 'table', 'code', 'hr', 'space']);

/**
 * What the walk has read so far (card #449): the text of the current block, the repository last
 * named in it and the one last named anywhere in the text, which a block does not reset.
 */
let walk = { before: '', repo: '', textRepo: '' };

/**
 * A bare #N the tokenizer took for a card, decided with the text before it (card #449). It stays a
 * card after "card" or when no PR context exists and N is a card number. It is a PR after "PR",
 * "pull request" or "issue", and when N is above the highest card. Then it opens, in this order: the
 * PR of the repository named earlier in the block (ignite#1002, then #1004), the PR of the only
 * repository of the Board with that number, the PR of the repository last named in the text, or the
 * PR of the card's own repository. With none of them it stays text instead of opening a card that
 * does not exist. (A #N among the card's own links was already settled by the tokenizer.)
 */
function settleCardRef(t: RefToken, before: string): void {
  const n = t.cardId!;
  if (CARD_WORD.test(before)) return;
  const afterPrWord = PR_WORD.test(before);
  const aboveCards = highestCardId > 0 && n > highestCardId;
  if (!afterPrWord && !aboveCards) return;
  const repo = walk.repo || (boardNumbered.has(n) ? '' : walk.textRepo || cardRepository);
  const href = repo ? githubIssue(repo, n) : boardNumbered.get(n);
  delete t.cardId;
  if (href) t.href = href;
}

const linksExtension: MarkedExtension = {
  gfm: true,
  breaks: true,
  extensions: [autoref],
  walkTokens(token) {
    if (token.type === 'link') markLinkChildren(token.tokens as Tokens.Generic[]);
    if (CONTEXT_BLOCKS.has(token.type)) {
      walk = { ...walk, before: '', repo: '' };
      return;
    }
    // Only the leaves carry text: a parent's raw would repeat what its children add.
    if ((token as Tokens.Generic).tokens?.length) return;
    if (token.type === 'autoref') {
      const t = token as RefToken;
      if (t.cardId && !t.href && !BOARD_CARD_URL.test(t.raw)) settleCardRef(t, walk.before);
      if (t.repo !== undefined) walk.repo = t.repo;
      if (t.repo) walk.textRepo = t.repo;
    }
    walk.before = (walk.before + (token.raw ?? '')).slice(-40);
  },
  renderer: {
    codespan(token) {
      const code = `<code>${escapeHtml(token.text)}</code>`;
      const path = (token as any).inLink ? null : codePath(token.text);
      return path ? localLink(path, code) : code;
    },
    link(token) {
      const path = hrefPath(token.href);
      if (path) return localLink(path, this.parser.parseInline(token.tokens));
      const card = BOARD_CARD_URL.exec(token.href ?? '');
      if (card) return cardLink(Number(card[1]), this.parser.parseInline(token.tokens));
      return false;
    },
  },
};

const md = new Marked(linksExtension);

/** Markdown to HTML, before sanitizing; exported for the tests, which run without a DOM. */
export function markdownToHtml(text: string): string {
  textRepos = addRepos(new Map(), [text ?? '']);
  walk = { before: '', repo: '', textRepo: '' };
  return md.parse(text ?? '', { async: false }) as string;
}

/** Markdown to sanitized HTML; links open in a new tab, and an image opens full size on click (D57). */
export function renderMarkdown(text: string): string {
  const clean = DOMPurify.sanitize(markdownToHtml(text));
  return linkImages(clean).replace(/<a /g, '<a target="_blank" rel="noreferrer" ');
}

/** Wraps each image that is not already inside a link in a link to itself. Input is sanitized HTML. */
export function linkImages(html: string): string {
  let depth = 0;
  return html.replace(/<a[\s>]|<\/a>|<img\b[^>]*>/g, (tag) => {
    if (tag.startsWith('</a')) {
      depth = Math.max(0, depth - 1);
      return tag;
    }
    if (tag.startsWith('<a')) {
      depth++;
      return tag;
    }
    const src = /\ssrc="([^"]*)"/.exec(tag)?.[1];
    return depth || !src ? tag : `<a href="${src}">${tag}</a>`;
  });
}
