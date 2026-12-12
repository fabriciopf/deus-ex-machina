import type { AppContext } from '../context.js';
import { dropReacted, parseSlackAnswer, reactionKey, type SlackItem } from '../shared/slack.js';
import { ConnectorWatcher, initShowsTool, toolResultText, type ConnectorReading, type ConnectorSpec } from './connector-watcher.js';

/** The Slack search tool, whatever the connector's server is called (`claude_ai_Slack` today). */
export const SLACK_SEARCH_TOOL = /^mcp__.*slack.*__slack_search_public_and_private$/i;
const SLACK_TOOL_NAME = 'mcp__claude_ai_Slack__slack_search_public_and_private';
/** The reactions tool: an emoji of the user on the newest message counts as answered (comment on card #351). */
export const SLACK_REACTIONS_TOOL = /^mcp__.*slack.*__slack_get_reactions$/i;
const SLACK_REACTIONS_TOOL_NAME = 'mcp__claude_ai_Slack__slack_get_reactions';
const SLACK_SERVER = /slack/i;

/** Days of messages the read looks at. Older conversations left unanswered are not "new" any more. */
export const SLACK_DAYS = 2;

/**
 * The connector has no unread state (measured 2026-11-25: `is:unread` is ignored and returns the
 * user's own messages), so "unread" is read as "waiting for you": a DM or group DM whose newest message
 * is from someone else, or a mention in a channel with no message of the user's there after it.
 * A reaction (emoji) of the user on that newest message, or on the mention, also counts as an answer.
 * The model groups and summarises; the code checks the shape and the reactions (D146).
 */
export function slackPrompt(now: Date): string {
  const after = new Date(now.getTime() - SLACK_DAYS * 86_400_000).toISOString().slice(0, 10);
  const base = `natural_language_query "", sort "timestamp", sort_dir "desc", limit 20, include_bots false`;
  // "detailed" without context shows the channel id and the Message_ts that the reactions tool needs.
  const common = `filters "after:${after}", ${base}, response_format "detailed", include_context false`;
  return [
    `Use as ferramentas do Slack slack_search_public_and_private e slack_get_reactions (se estiverem adiadas, carregue as duas antes com ToolSearch, busca "select:${SLACK_TOOL_NAME},${SLACK_REACTIONS_TOOL_NAME}").`,
    'O seu user_id do Slack está na descrição da ferramenta (chamado aqui de MEU_ID): mensagens com esse ID são suas.',
    `Faça três buscas: (1) channel_types "im,mpim", keywords [], ${common};`,
    `(2) channel_types "public_channel,private_channel", keywords ["<@MEU_ID>"] (troque MEU_ID pelo seu ID), ${common};`,
    `(3) channel_types "public_channel,private_channel", keywords [], filters "from:<@MEU_ID> after:${after}" (troque MEU_ID), ${base}, response_format "concise".`,
    'Candidatos: cada DM ou grupo da busca 1 cuja mensagem MAIS RECENTE foi enviada por outra pessoa, não por você;',
    'e cada canal da busca 2 com menção a você sem nenhuma mensagem sua (busca 3) no mesmo canal depois da menção.',
    'Para cada candidato, chame slack_get_reactions com o channel_id (o ID do Channel) e o message_ts (o Message_ts) dessa mensagem mais recente ou da menção; chame todas de uma vez, em paralelo.',
    'Se houver uma reação (emoji) com MEU_ID, você já respondeu: o candidato NÃO entra. Os demais entram. Se a chamada de reações falhar, o candidato entra.',
    'Para cada um: kind = "dm" (conversa só entre vocês dois), "grupo" (DM em grupo) ou "canal"; where = "DM", "grupo com <primeiros nomes dos outros>" ou "#nome-do-canal";',
    'from = nome de quem mandou a mensagem mais recente (ou a menção); at = data e hora dela em ISO 8601 com fuso (ex.: 2026-11-25T16:28:00-03:00);',
    'topic = do que se trata, em até 8 palavras, em português; channel = o ID do Channel; ts = o Message_ts dessa mensagem.',
    'Responda só com JSON, sem texto antes ou depois: {"me":"MEU_ID","items":[{"kind":"...","where":"...","from":"...","at":"...","topic":"...","channel":"...","ts":"..."}]}. Sem nenhum: {"me":"MEU_ID","items":[]}.',
  ].join(' ');
}

/** The user's Slack id the model gave in the answer (`"me":"U…"`), or null. */
export function slackMe(answer: string): string | null {
  const m = /"me"\s*:\s*"([UW][A-Z0-9]{5,})"/.exec(answer);
  return m ? m[1] : null;
}

/**
 * Reads a `claude -p --output-format stream-json` transcript. The answer only counts when the
 * session really searched Slack and no search failed: otherwise the items could be invented.
 * Items whose message got a reaction of the user (per the reactions tool's own result) are dropped;
 * a failed reactions call does not fail the read, the item just stays.
 */
export function readSlackStream(lines: string[]): ConnectorReading<{ items: SlackItem[] }> {
  let hasTool = false;
  const callIds = new Set<string>();
  /** Reactions calls: tool_use id → channel/ts key. */
  const reactionCalls = new Map<string, string>();
  /** Reactions results by key, to check against the user's id once the answer gives it. */
  const reactionTexts = new Map<string, string>();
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
      if (ev.type === 'assistant' && c?.type === 'tool_use' && SLACK_REACTIONS_TOOL.test(String(c.name))) {
        const { channel_id, message_ts } = c.input ?? {};
        if (typeof channel_id === 'string' && typeof message_ts === 'string') reactionCalls.set(c.id, reactionKey(channel_id, message_ts));
      }
      if (ev.type === 'user' && c?.type === 'tool_result' && reactionCalls.has(c.tool_use_id) && !c.is_error) {
        reactionTexts.set(reactionCalls.get(c.tool_use_id)!, toolResultText(c));
      }
      if (ev.type === 'user' && c?.type === 'tool_result' && callIds.has(c.tool_use_id)) {
        if (c.is_error || /^\s*\{?\s*"?error/i.test(toolResultText(c))) failed = true;
        else searched = true;
      }
    }
  }
  const items = searched && !failed && answer !== null ? parseSlackAnswer(answer) : null;
  if (!items) return { hasTool, data: null };
  const me = slackMe(answer!);
  const reacted = new Set<string>();
  if (me) for (const [key, text] of reactionTexts) if (text.includes(`(${me})`)) reacted.add(key);
  return { hasTool, data: { items: dropReacted(items, reacted) } };
}

export const slackSpec: ConnectorSpec<{ items: SlackItem[] }> = {
  event: 'slack.changed',
  allowedTools: [SLACK_TOOL_NAME, SLACK_REACTIONS_TOOL_NAME],
  // ToolSearch, the three searches, the reactions (in parallel, maybe in two rounds) and the answer.
  maxTurns: 12,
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
