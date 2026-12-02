import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { MailWatcher, readMailStream } from '../src/service/mail.js';
import { idDate, parseMailThreads, senderName } from '../src/shared/mail.js';
import { makeContext, tempDir } from './helpers.js';

const FAKE = path.resolve('test/fake-mail.mjs');
const TOOL = 'mcp__claude_ai_Gmail__search_threads';

// Shape from the tool description of the claude.ai Gmail connector's search_threads (THREAD_VIEW_SUMMARY).
// The real answer (2026-12-02) leaves out date, viewUrl and labelIds: see 'the real answer' below.
const thread = (over: Record<string, unknown> = {}, msg: Record<string, unknown> = {}) => ({
  id: 't1',
  messageCount: 2,
  viewUrl: 'https://mail.google.com/mail/u/0/#inbox/t1',
  messages: [
    {
      id: 'm2',
      sender: 'Ana Souza <ana@cliente.com>',
      date: '2026-11-25T19:10:00Z',
      subject: 'Fechamento de outubro',
      snippet: '…',
      labelIds: ['UNREAD', 'INBOX'],
      ...msg,
    },
  ],
  ...over,
});

describe('parsing search_threads', () => {
  it('takes sender name, date, subject and link of each unread thread, newest first', () => {
    const got = parseMailThreads({ threads: [thread(), thread({ id: 't2', viewUrl: 'https://mail.google.com/x' }, { sender: 'bot@x.com', date: '2026-11-25T20:00:00Z', subject: 'Alerta' })] });
    expect(got?.total).toBe(2);
    expect(got?.more).toBe(false);
    expect(got?.items.map((i) => [i.from, i.subject])).toEqual([
      ['bot@x.com', 'Alerta'],
      ['Ana Souza', 'Fechamento de outubro'],
    ]);
    expect(got?.items[1].link).toBe('https://mail.google.com/mail/u/0/#inbox/t1');
  });

  it('an empty object is zero threads; anything else unknown is a failed read', () => {
    expect(parseMailThreads({})).toEqual({ items: [], total: 0, more: false });
    expect(parseMailThreads({ error: 'x' })).toBeNull();
    expect(parseMailThreads('nope')).toBeNull();
  });

  it('marks a full page with a next page as "more", and never links outside https', () => {
    const got = parseMailThreads({ threads: [thread({ viewUrl: 'javascript:alert(1)' }, { viewUrl: undefined })], nextPageToken: 'abc' });
    expect(got?.more).toBe(true);
    expect(got?.items[0].link).toBe('https://mail.google.com/mail/u/0/#inbox');
  });

  it('the real answer, without date nor link: time from the message id, link from the thread id', () => {
    // Same shape as a real search_threads answer of 2026-12-02 (names and subjects made up).
    const real = {
      resultCountEstimate: '2',
      threads: [
        { id: '1a221b397476fbae', messageCount: 1, messages: [{ id: '1a221b397476fbae', sender: 'ana@x.com', subject: 'Recusado: alinhamento', threadId: '1a221b397476fbae', toRecipients: ['eu@x.com'] }] },
        { id: '1a2374c91f145b09', messageCount: 3, messages: [{ id: '1a237cf407b54db6', sender: 'bot@x.com', subject: 'Aviso', threadId: '1a2374c91f145b09' }] },
      ],
    };
    const got = parseMailThreads(real);
    expect(got?.total).toBe(2);
    expect(got?.items.map((i) => [i.from, i.at, i.link])).toEqual([
      ['bot@x.com', '2026-12-02T17:30:59.067Z', 'https://mail.google.com/mail/u/0/#all/1a2374c91f145b09'],
      ['ana@x.com', '2026-11-28T10:29:07.527Z', 'https://mail.google.com/mail/u/0/#all/1a221b397476fbae'],
    ]);
  });

  it('reads a time only from a Gmail-like id, never one in the future or before Gmail', () => {
    expect(idDate('1a221b397476fbae')).toBe('2026-11-28T10:29:07.527Z');
    expect(idDate('t1')).toBeNull();
    expect(idDate('ffffffffffffffff')).toBeNull();
    expect(idDate('0000000000000001')).toBeNull();
    expect(idDate(42)).toBeNull();
  });

  it('reads the sender in its usual forms', () => {
    expect(senderName('"Souza, Ana" <ana@x.com>')).toBe('Souza, Ana');
    expect(senderName('ana@x.com', { 'ana@x.com': 'Ana' })).toBe('Ana');
    expect(senderName({ email: 'a@x.com', name: 'A' })).toBe('A');
    expect(senderName('Ana@x.com', [{ displayName: 'Ana Souza', emailAddress: 'ana@x.com' }])).toBe('Ana Souza');
  });
});

describe('reading the stream', () => {
  const init = (tools: string[]) => JSON.stringify({ type: 'system', subtype: 'init', tools });
  it('takes the threads from the tool result, never from the model text', () => {
    const r = readMailStream([
      init([TOOL]),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'x', name: TOOL }] } }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'x', content: JSON.stringify({ threads: [thread()] }) }] } }),
      JSON.stringify({ type: 'result', result: '{"threads":[]}' }),
    ]);
    expect(r.hasTool).toBe(true);
    expect(r.data?.total).toBe(1);
  });
  it('without the tool, or without a call, there is no data', () => {
    expect(readMailStream([init(['ToolSearch'])])).toEqual({ hasTool: false, data: null });
    expect(readMailStream([init([TOOL]), JSON.stringify({ type: 'result', result: '{}' })]).data).toBeNull();
  });
});

describe('MailWatcher', () => {
  it('with the connector: the unread threads reach /api/board, through a light session', async () => {
    process.env.FAKE_MAIL = 'threads';
    process.env.FAKE_MAIL_RAW = JSON.stringify({ threads: [thread()] });
    const log = path.join(tempDir(), 'mail.log');
    process.env.FAKE_MAIL_LOG = log;
    const ctx = makeContext({ claudeBin: process.execPath, claudeArgsPrefix: [FAKE] });
    const watcher = new MailWatcher(ctx);
    ctx.mail = watcher;
    const msgs: string[] = [];
    ctx.bus.subscribe((m) => msgs.push(m.type));
    const s = await watcher.refresh();
    expect(s.available).toBe(true);
    expect(s.total).toBe(1);
    expect(msgs).toContain('mail.changed');
    const call = JSON.parse(fs.readFileSync(log, 'utf8').split('\n')[0]);
    expect(call.args[call.args.indexOf('--allowedTools') + 1]).toBe(`ToolSearch,${TOOL}`);
    expect(call.args).not.toContain('--strict-mcp-config');
    const app = await buildApp(ctx);
    const board = (await app.inject({ method: 'GET', url: '/api/board' })).json();
    expect(board.mail.items[0].from).toBe('Ana Souza');
    await app.close();
  }, 20_000);

  it('without the connector: unavailable', async () => {
    process.env.FAKE_MAIL = 'none';
    const ctx = makeContext({ claudeBin: process.execPath, claudeArgsPrefix: [FAKE] });
    expect((await new MailWatcher(ctx).refresh()).available).toBe(false);
  }, 20_000);
});
