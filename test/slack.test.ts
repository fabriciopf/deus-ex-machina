import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { MISSES_TO_HIDE as SLACK_MISSES_TO_HIDE } from '../src/service/connector-watcher.js';
import { readSlackStream, slackMe, slackPrompt, slackSpec, SlackWatcher } from '../src/service/slack.js';
import { dropReacted, newestAt, parseSlackAnswer, pendingSlack, reactionKey, SLACK_MAX_ITEMS, slackKind } from '../src/shared/slack.js';
import { makeContext, tempDir } from './helpers.js';

const FAKE = path.resolve('test/fake-slack.mjs');
const TOOL = 'mcp__claude_ai_Slack__slack_search_public_and_private';
// Shape of a real answer of the haiku read (2026-11-25).
const ANSWER = '{"items":[{"from":"Juliano Silveira de Freitas","where":"DM","at":"2026-11-25T16:28:00-03:00","topic":"Dúvidas sobre o card PROD-1885 (notas fiscais)"}]}';

describe('the answer', () => {
  it('reads the items, newest first, also inside a fence or after words', () => {
    const got = parseSlackAnswer(
      'Aqui:\n```json\n{"items":[{"from":"A","where":"DM","at":"2026-11-25T10:00:00-03:00","topic":"x"},{"from":"B","where":"grupo com C","at":"2026-11-25T11:00:00-03:00","topic":"y"}]}\n```',
    );
    expect(got?.map((i) => i.from)).toEqual(['B', 'A']);
  });

  it('drops items without sender or date, and defaults the place to DM', () => {
    const got = parseSlackAnswer('{"items":[{"from":"","at":"2026-11-25T10:00:00Z"},{"from":"A","at":"ontem"},{"from":"B","at":"2026-11-25T10:00:00Z","topic":"t"}]}');
    expect(got).toEqual([{ kind: 'dm', from: 'B', where: 'DM', at: '2026-11-25T10:00:00Z', topic: 't' }]);
  });

  it('is a failed read when there is no items list', () => {
    expect(parseSlackAnswer('Não encontrei nada.')).toBeNull();
    expect(parseSlackAnswer('{"conversas":[]}')).toBeNull();
    expect(parseSlackAnswer('{"items":[]}')).toEqual([]);
  });

  it('caps the list and the topic length', () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ from: `P${i}`, at: new Date(Date.UTC(2026, 10, 25, 0, i)).toISOString(), topic: 'x'.repeat(200) }));
    const got = parseSlackAnswer(JSON.stringify({ items: many }))!;
    expect(got).toHaveLength(SLACK_MAX_ITEMS);
    expect(got[0].topic.length).toBeLessThanOrEqual(80);
  });

  it('dismissing keeps out what is not newer than the dismissed time', () => {
    const items = parseSlackAnswer('{"items":[{"from":"A","at":"2026-11-25T10:00:00Z"},{"from":"B","at":"2026-11-25T11:00:00Z"}]}')!;
    const seen = newestAt(items);
    expect(pendingSlack(items, seen)).toEqual([]);
    expect(pendingSlack(items, Date.parse('2026-11-25T10:30:00Z')).map((i) => i.from)).toEqual(['B']);
  });

  it('tells a DM from a group and a channel (comment on card #351)', () => {
    expect(slackKind('canal', '#cbs-ibs')).toBe('channel');
    expect(slackKind(undefined, '#cbs-ibs')).toBe('channel');
    expect(slackKind('grupo', 'grupo com Ana')).toBe('group');
    expect(slackKind(undefined, 'grupo com Ana')).toBe('group');
    expect(slackKind('dm', 'DM')).toBe('dm');
    expect(slackKind('xyz', 'DM')).toBe('dm');
    const [item] = parseSlackAnswer('{"items":[{"kind":"canal","where":"#cbs-ibs","from":"Hugo","at":"2026-11-24T15:24:41-03:00","topic":"combinados com a SLAV"}]}')!;
    expect(item.kind).toBe('channel');
  });

  it('the prompt searches DMs, group DMs and channel mentions of the last 2 days', () => {
    const p = slackPrompt(new Date('2026-11-25T20:00:00Z'));
    expect(p).toContain('"im,mpim"');
    expect(p).toContain('"public_channel,private_channel"');
    expect(p).toContain('<@MEU_ID>');
    expect(p).toContain('after:2026-11-23');
  });
});

describe('reading the stream', () => {
  const init = (tools: string[]) => JSON.stringify({ type: 'system', subtype: 'init', tools });
  const call = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'x', name: TOOL }] } });
  const ok = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'x', content: 'r' }] } });
  const result = JSON.stringify({ type: 'result', is_error: false, result: ANSWER });

  it('no Slack tool in the session means no connector', () => {
    expect(readSlackStream([init(['ToolSearch'])])).toEqual({ hasTool: false, data: null });
  });
  it('a connector still connecting at init counts as present (measured 2026-11-25)', () => {
    const pending = JSON.stringify({ type: 'system', subtype: 'init', tools: ['ToolSearch'], mcp_servers: [{ name: 'claude.ai Slack', status: 'pending' }] });
    expect(readSlackStream([pending]).hasTool).toBe(true);
    const failedServer = JSON.stringify({ type: 'system', subtype: 'init', tools: ['ToolSearch'], mcp_servers: [{ name: 'claude.ai Slack', status: 'failed' }] });
    expect(readSlackStream([failedServer]).hasTool).toBe(false);
    expect(readSlackStream([pending, call, ok, result]).data?.items).toHaveLength(1);
  });
  it('an answer counts only after a successful search', () => {
    expect(readSlackStream([init([TOOL]), call, ok, result]).data?.items[0].from).toBe('Juliano Silveira de Freitas');
    expect(readSlackStream([init([TOOL]), result]).data).toBeNull();
    const failed = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'x', is_error: true, content: 'auth' }] } });
    expect(readSlackStream([init([TOOL]), call, failed, result]).data).toBeNull();
    // One search ok and another failed: the answer may miss conversations, so it does not count.
    const call2 = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'y', name: TOOL }] } });
    const failed2 = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'y', is_error: true, content: 'x' }] } });
    expect(readSlackStream([init([TOOL]), call, ok, call2, failed2, result]).data).toBeNull();
  });

  // Comment on card #351: an emoji of the user on the newest message counts as answered.
  describe('an emoji of the user counts as answered', () => {
    const REACT = 'mcp__claude_ai_Slack__slack_get_reactions';
    const two =
      '{"me":"U0B9BTH62CS","items":[' +
      '{"kind":"dm","where":"DM","from":"Maicon","at":"2026-12-02T17:43:08-03:00","topic":"a","channel":"D0B9QLA0H1V","ts":"1796244188.668069"},' +
      '{"kind":"dm","where":"DM","from":"Dmitriy","at":"2026-12-02T14:00:11-03:00","topic":"b","channel":"D0BP6MGNJBU","ts":"1796230811.101659"}]}';
    const react = (id: string, channel: string, ts: string) =>
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: REACT, input: { channel_id: channel, message_ts: ts } }] } });
    const reacted = (id: string, text: string, isError = false) =>
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: [{ type: 'text', text }] }] } });
    const res = (a: string) => JSON.stringify({ type: 'result', is_error: false, result: a });
    // Real result of slack_get_reactions (2026-12-03).
    const MINE = '{"result":"Reactions on message:\\n\\n:+1::skin-tone-2: × 1 — Fabrício Figueiredo (U0B9BTH62CS)"}';
    const OTHERS = '{"result":"Reactions on message:\\n\\n:eyes: × 1 — Maicon Lara (U0AE3P73K9Q)"}';

    it('drops the message the user reacted to, even when the model kept it', () => {
      const lines = [init([TOOL]), call, ok, react('r1', 'D0B9QLA0H1V', '1796244188.668069'), reacted('r1', MINE), res(two)];
      expect(readSlackStream(lines).data?.items.map((i) => i.from)).toEqual(['Dmitriy']);
    });
    it('keeps it when only someone else reacted, when the reactions call failed, or without the user id', () => {
      const base = [init([TOOL]), call, ok, react('r1', 'D0B9QLA0H1V', '1796244188.668069')];
      expect(readSlackStream([...base, reacted('r1', OTHERS), res(two)]).data?.items).toHaveLength(2);
      expect(readSlackStream([...base, reacted('r1', 'auth', true), res(two)]).data?.items).toHaveLength(2);
      expect(readSlackStream([...base, reacted('r1', MINE), res(two.replace('"me":"U0B9BTH62CS",', ''))]).data?.items).toHaveLength(2);
    });
    it('a failed reactions call does not fail the read', () => {
      expect(readSlackStream([init([TOOL]), call, ok, react('r1', 'D0B9QLA0H1V', '1'), reacted('r1', 'x', true), res(two)]).data).not.toBeNull();
    });
    it('the answer keeps channel and ts; the prompt asks for the reactions and the tool is allowed', () => {
      const [item] = parseSlackAnswer(two)!;
      expect(item).toMatchObject({ channel: 'D0B9QLA0H1V', ts: '1796244188.668069' });
      expect(dropReacted([item], new Set([reactionKey('D0B9QLA0H1V', '1796244188.668069')]))).toEqual([]);
      const p = slackPrompt(new Date('2026-12-03T12:00:00Z'));
      expect(p).toContain('slack_get_reactions');
      expect(p).toContain('response_format "detailed", include_context false');
      expect(slackMe(two)).toBe('U0B9BTH62CS');
      expect(slackSpec.allowedTools).toContain(REACT);
    });
  });
});

describe('SlackWatcher', () => {
  const setup = (mode: string, answer = ANSWER) => {
    process.env.FAKE_SLACK = mode;
    process.env.FAKE_SLACK_ANSWER = answer;
    const log = path.join(tempDir(), 'slack.log');
    process.env.FAKE_SLACK_LOG = log;
    const ctx = makeContext({ claudeBin: process.execPath, claudeArgsPrefix: [FAKE] });
    const watcher = new SlackWatcher(ctx);
    ctx.slack = watcher;
    return { ctx, watcher, log };
  };

  it('without the connector: unavailable, and the session is cut short', async () => {
    const { watcher } = setup('none');
    const t0 = Date.now();
    expect((await watcher.refresh()).available).toBe(false);
    expect(Date.now() - t0).toBeLessThan(8_000);
  }, 20_000);

  it('with the connector: the items, the plan usage, a light session, and /api/board carries them', async () => {
    const { ctx, watcher, log } = setup('items');
    const msgs: string[] = [];
    ctx.bus.subscribe((m) => msgs.push(m.type));
    const s = await watcher.refresh();
    expect(s.available).toBe(true);
    expect(s.items.map((i) => i.from)).toEqual(['Juliano Silveira de Freitas']);
    expect(msgs).toContain('slack.changed');
    expect(ctx.usage?.get()?.fiveHour?.utilization).toBe(0.37);
    const callLine = JSON.parse(fs.readFileSync(log, 'utf8').split('\n')[0]);
    expect(callLine.args).not.toContain('--safe-mode');
    expect(callLine.args).not.toContain('--strict-mcp-config');
    expect(callLine.args[callLine.args.indexOf('--tools') + 1]).toBe('ToolSearch');
    expect(callLine.args[callLine.args.indexOf('--allowedTools') + 1]).toBe(`ToolSearch,${TOOL},mcp__claude_ai_Slack__slack_get_reactions`);
    const app = await buildApp(ctx);
    const board = (await app.inject({ method: 'GET', url: '/api/board' })).json();
    expect(board.slack.items).toHaveLength(1);
    await app.close();
  }, 20_000);

  it('an answer without a search keeps the last good items', async () => {
    const { watcher } = setup('items');
    await watcher.refresh();
    process.env.FAKE_SLACK = 'nosearch';
    process.env.FAKE_SLACK_ANSWER = '{"items":[]}';
    expect((await watcher.refresh()).items).toHaveLength(1);
  }, 20_000);

  it('a working strip survives reads without the connector until the third in a row', async () => {
    const { watcher } = setup('items');
    await watcher.refresh();
    process.env.FAKE_SLACK = 'none';
    for (let i = 1; i < SLACK_MISSES_TO_HIDE; i++) expect((await watcher.refresh()).available).toBe(true);
    expect((await watcher.refresh()).available).toBe(false);
  }, 60_000);
});
