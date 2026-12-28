import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server/app.js';
import { isDoublyEscaped, undoDoubleEscape } from '../src/shared/escaped-markdown.js';
import { makeContext } from './helpers.js';

// Card #689 (D150): Markdown that reaches the MCP escaped twice is stored with real line breaks.

const BS = '\\';
/** Builds the text the agent sent: every line break and quote written as its JSON escape. */
const escapeTwice = (s: string) => s.replace(/\\/g, BS + BS).replace(/"/g, BS + '"').replace(/\n/g, BS + 'n');

// Shape of card #683 as stored on 22/12/2026, trimmed.
const ORIGINAL = [
  '## O que é',
  '',
  'O Robson pediu um double check da reforma no **preprod hoje, 22/12**.',
  '',
  'Contexto na mesma thread:',
  '- O plano do Rudolf: subir no preprod em 22/12.',
  '- O Maicon tem o documento do "teste visual".',
  '',
  '## O que fazer',
  '',
  '1. Esperar o aviso de que subiu no preprod.',
  '2. Rodar o roteiro em C:\\Users\\voce\\roteiro.',
].join('\n');

describe('undoDoubleEscape', () => {
  it('restores the line breaks, quotes and backslashes of a description escaped twice', () => {
    const sent = escapeTwice(ORIGINAL);
    expect(sent).not.toContain('\n');
    expect(isDoublyEscaped(sent)).toBe(true);
    expect(undoDoubleEscape(sent)).toBe(ORIGINAL);
  });

  it('also undoes a list without blank lines, a heading after one break and \\r\\n', () => {
    expect(undoDoubleEscape(`Passos:${BS}n- um${BS}n- dois`)).toBe('Passos:\n- um\n- dois');
    expect(undoDoubleEscape(`Resumo${BS}n## Detalhe`)).toBe('Resumo\n## Detalhe');
    expect(undoDoubleEscape(`Lista${BS}r${BS}n1. a${BS}r${BS}n2. b`)).toBe('Lista\n1. a\n2. b');
    expect(undoDoubleEscape(`A${BS}n${BS}nAcentua${BS}u00e7${BS}u00e3o`)).toBe('A\n\nAcentuação');
  });

  it('keeps text that has real line breaks, even with literal escapes inside', () => {
    const code = "Teste:\n\n```ts\nconst title = 'x\\n\\n';\n```";
    expect(undoDoubleEscape(code)).toBe(code);
  });

  it('keeps one-line text whose backslash-n is not a Markdown break', () => {
    const paths = 'Node em C:\\nvm4w\\nodejs e cache em %LOCALAPPDATA%\\npm-cache';
    expect(isDoublyEscaped(paths)).toBe(false);
    expect(undoDoubleEscape(paths)).toBe(paths);
    const mention = 'O regex /\\n/ casa a quebra; o "\\n" literal fica.';
    expect(undoDoubleEscape(mention)).toBe(mention);
    expect(undoDoubleEscape('')).toBe('');
    expect(undoDoubleEscape(undefined)).toBeUndefined();
  });
});

describe('MCP tools store Markdown escaped twice with real line breaks', () => {
  const ctx = makeContext();
  const s = ctx.service;
  let app: FastifyInstance;
  let url: string;

  beforeAll(async () => {
    app = await buildApp(ctx, { serveUi: false });
    await app.listen({ port: 0, host: '127.0.0.1' });
    url = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    await app.close();
  });

  async function mcp() {
    const c = new Client({ name: 'test', version: '0' });
    await c.connect(new StreamableHTTPClientTransport(new URL('/mcp', url)));
    return c;
  }
  const text = (r: any) => r.content.map((c: any) => c.text).join('\n');

  it('card_create, card_update, card_comment and card_submit_for_review', async () => {
    const c = await mcp();
    const sent = escapeTwice(ORIGINAL);
    const created = JSON.parse(text(await c.callTool({ name: 'card_create', arguments: { title: 'Reforma no preprod', description: sent } }))).created;
    expect(s.getCard(created.id).descriptionMd).toBe(ORIGINAL);

    const updated = `${ORIGINAL}\n\n## Pronto quando\n\nResultado na thread.`;
    await c.callTool({ name: 'card_update', arguments: { id: created.id, description: escapeTwice(updated) } });
    expect(s.getCard(created.id).descriptionMd).toBe(updated);

    const comment = 'Feito:\n\n- passo 1\n- passo 2';
    await c.callTool({ name: 'card_comment', arguments: { id: created.id, text: escapeTwice(comment) } });
    const pathComment = 'Rodei com o Node de C:\\nvm4w\\nodejs.';
    await c.callTool({ name: 'card_comment', arguments: { id: created.id, text: pathComment } });

    const summary = '## Entrega\n\nTudo certo.';
    await c.callTool({ name: 'card_submit_for_review', arguments: { id: created.id, summary: escapeTwice(summary) } });

    const bodies = s.getCardDetail(created.id).comments.filter((x) => x.author === 'claude').map((x) => x.bodyMd);
    expect(bodies).toContain(comment);
    expect(bodies).toContain(pathComment);
    expect(bodies).toContain(summary);
    expect(bodies.some((b) => b.includes(`${BS}n${BS}n`))).toBe(false);
    await c.close();
  });

  it('a description already right is stored as sent', async () => {
    const c = await mcp();
    const created = JSON.parse(text(await c.callTool({ name: 'card_create', arguments: { title: 'Certo', description: ORIGINAL } }))).created;
    expect(s.getCard(created.id).descriptionMd).toBe(ORIGINAL);
    await c.close();
  });
});
