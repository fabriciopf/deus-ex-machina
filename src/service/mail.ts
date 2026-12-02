import type { AppContext } from '../context.js';
import { MAIL_PAGE, MAIL_QUERY, parseMailThreads, type MailState } from '../shared/mail.js';
import { ConnectorWatcher, initShowsTool, toolResultText, type ConnectorReading, type ConnectorSpec } from './connector-watcher.js';

/** The Gmail thread search, whatever the connector's server is called (`claude_ai_Gmail` today). */
export const MAIL_SEARCH_TOOL = /^mcp__.*gmail.*__search_threads$/i;
const MAIL_TOOL_NAME = 'mcp__claude_ai_Gmail__search_threads';
const MAIL_SERVER = /gmail/i;

type MailData = Omit<MailState, 'available' | 'checkedAt'>;

const PROMPT = `Chame a ferramenta do Gmail search_threads (se ela estiver adiada, carregue antes com ToolSearch, busca "gmail search_threads") com query "${MAIL_QUERY}", pageSize ${MAIL_PAGE} e view "THREAD_VIEW_SUMMARY". Depois responda só OK.`;

/**
 * Reads the stream: the threads come from the tool result itself, never from the model's text, so a
 * sender, a date or a link cannot be mistyped (same rule as the agenda, D62).
 */
export function readMailStream(lines: string[]): ConnectorReading<MailData> {
  let hasTool = false;
  const callIds = new Set<string>();
  let data: MailData | null = null;
  for (const line of lines) {
    if (!line.trim()) continue;
    let ev: any;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.type === 'system' && ev.subtype === 'init') hasTool = initShowsTool(ev, MAIL_SEARCH_TOOL, MAIL_SERVER);
    const content = ev.message?.content;
    if (!Array.isArray(content)) continue;
    for (const c of content) {
      if (ev.type === 'assistant' && c?.type === 'tool_use' && MAIL_SEARCH_TOOL.test(String(c.name))) {
        callIds.add(c.id);
        hasTool = true;
      }
      if (ev.type === 'user' && c?.type === 'tool_result' && callIds.has(c.tool_use_id) && !c.is_error && data === null) {
        try {
          data = parseMailThreads(JSON.parse(toolResultText(c)));
        } catch {
          // Not JSON: a failed read.
        }
      }
    }
  }
  return { hasTool, data };
}

export const mailSpec: ConnectorSpec<MailData> = {
  event: 'mail.changed',
  allowedTools: [MAIL_TOOL_NAME],
  maxTurns: 4,
  minutes: (c) => c.mailRefreshMinutes,
  prompt: () => PROMPT,
  read: readMailStream,
  empty: { items: [], total: 0, more: false },
};

/** Unread e-mails of the inbox, for the same notice as Slack (D146). */
export class MailWatcher extends ConnectorWatcher<MailData> {
  constructor(ctx: AppContext) {
    super(ctx, mailSpec, 25_000);
  }
}
