import type { AppContext } from '../context.js';
import { parseSlackAnswer, type SlackItem } from '../shared/slack.js';
import { ConnectorWatcher, initShowsTool, toolResultText, type ConnectorReading, type ConnectorSpec } from './connector-watcher.js';

/** The Slack search tool, whatever the connector's server is called (`claude_ai_Slack` today). */
export const SLACK_SEARCH_TOOL = /^mcp__.*slack.*__slack_search_public_and_private$/i;
const SLACK_TOOL_NAME = 'mcp__claude_ai_Slack__slack_search_public_and_private';
const SLACK_SERVER = /slack/i;

/** Days of messages the read looks at. Older conversations left unanswered are not "new" any more. */
export const SLACK_DAYS = 2;

/**
 * The connector has no unread state (measured 2026-11-25: `is:unread` is ignored and returns the
 * user's own messages), so "unread" is read as "waiting for you": a DM or group DM whose newest message
 * is from someone else, or a mention in a channel with no message of the user's there after it.
 * The model groups and summarises; the code checks the shape (D146).
 */
export function slackPrompt(now: Date): string {
  const after = new Date(now.getTime() - SLACK_DAYS * 86_400_000).toISOString().slice(0, 10);
  const common = `filters "after:${after}", natural_language_query "", sort "timestamp", sort_dir "desc", limit 20, response_format "concise", include_bots false`;
  return [
    'Use a ferramenta do Slack slack_search_public_and_private (se ela estiver adiada, carregue antes com ToolSearch, busca "slack search public and private").',
    'O seu user_id do Slack está na descrição da ferramenta (chamado aqui de MEU_ID): mensagens com esse ID são suas.',
    `Faça três buscas: (1) channel_types "im,mpim", keywords [], ${common};`,
    `(2) channel_types "public_channel,private_channel", keywords ["<@MEU_ID>"] (troque MEU_ID pelo seu ID), ${common};`,
    `(3) channel_types "public_channel,private_channel", keywords [], filters "from:<@MEU_ID> after:${after}" (troque MEU_ID), as demais opções iguais.`,
    'Entram na resposta: cada DM ou grupo da busca 1 cuja mensagem MAIS RECENTE foi enviada por outra pessoa, não por você;',
    'e cada canal da busca 2 com menção a você sem nenhuma mensagem sua (busca 3) no mesmo canal depois da menção.',
    'Para cada um: kind = "dm" (conversa só entre vocês dois), "grupo" (DM em grupo) ou "canal"; where = "DM", "grupo com <primeiros nomes dos outros>" ou "#nome-do-canal";',
    'from = nome de quem mandou a mensagem mais recente (ou a menção); at = data e hora dela em ISO 8601 com fuso (ex.: 2026-11-25T16:28:00-03:00);',
    'topic = do que se trata, em até 8 palavras, em português.',
    'Responda só com JSON, sem texto antes ou depois: {"items":[{"kind":"...","where":"...","from":"...","at":"...","topic":"..."}]}. Sem nenhum: {"items":[]}.',
  ].join(' ');
}

/**
 * Reads a `claude -p --output-format stream-json` transcript. The answer only counts when the
 * session really searched Slack and no search failed: otherwise the items could be invented.
 */
export function readSlackStream(lines: string[]): ConnectorReading<{ items: SlackItem[] }> {
  let hasTool = false;
  const callIds = new Set<string>();
  let searched = false;
  let failed = false;
  let answer: string | null = null;
  for (const line of lines) {
    if (!line.trim()) continue;
    let ev: any;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.type === 'system' && ev.subtype === 'init') hasTool = initShowsTool(ev, SLACK_SEARCH_TOOL, SLACK_SERVER);
    if (ev.type === 'result' && !ev.is_error && typeof ev.result === 'string') answer = ev.result;
    const content = ev.message?.content;
    if (!Array.isArray(content)) continue;
    for (const c of content) {
      if (ev.type === 'assistant' && c?.type === 'tool_use' && SLACK_SEARCH_TOOL.test(String(c.name))) {
        callIds.add(c.id);
        hasTool = true;
      }
      if (ev.type === 'user' && c?.type === 'tool_result' && callIds.has(c.tool_use_id)) {
        if (c.is_error || /^\s*\{?\s*"?error/i.test(toolResultText(c))) failed = true;
        else searched = true;
      }
    }
  }
  const items = searched && !failed && answer !== null ? parseSlackAnswer(answer) : null;
  return { hasTool, data: items ? { items } : null };
}

export const slackSpec: ConnectorSpec<{ items: SlackItem[] }> = {
  event: 'slack.changed',
  allowedTools: [SLACK_TOOL_NAME],
  maxTurns: 6,
  minutes: (c) => c.slackRefreshMinutes,
  prompt: slackPrompt,
  read: readSlackStream,
  empty: { items: [] },
};

/** Slack conversations waiting for the user, for the notice at the foot (D146). */
export class SlackWatcher extends ConnectorWatcher<{ items: SlackItem[] }> {
  constructor(ctx: AppContext) {
    super(ctx, slackSpec, 15_000);
  }
}
