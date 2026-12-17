import { afterEach, describe, expect, it } from 'vitest';
import { codePath, hrefPath, linkTarget, markdownToHtml, setBoardRefs, setCardLinks, setLinkContext } from '../src/ui/markdown.js';

// Card #309: links inside the card texts (description, comments, summaries, questions).

const html = (md: string) => markdownToHtml(md);

describe('links in card texts', () => {
  afterEach(() => {
    setLinkContext({});
    setCardLinks([]);
  });

  it('keeps plain URLs as links', () => {
    expect(html('veja https://example.com/a?b=1')).toContain('<a href="https://example.com/a?b=1">');
  });

  it('links a Jira key only when the Jira address is set', () => {
    expect(html('ver PROD-1234 hoje')).not.toContain('<a');
    setLinkContext({ jiraBaseUrl: 'https://acme.atlassian.net/' });
    expect(html('ver PROD-1234 hoje')).toContain('<a href="https://acme.atlassian.net/browse/PROD-1234">PROD-1234</a>');
    expect(html('(STAYS2-12).')).toContain('/browse/STAYS2-12">STAYS2-12</a>');
  });

  it('leaves standards and zero-padded codes as text', () => {
    setLinkContext({ jiraBaseUrl: 'https://acme.atlassian.net' });
    for (const s of ['UTF-8', 'ISO-8601', 'SHA-256', 'CVE-2024-1234', 'GOV-04', 'H2-2026', 'Q3-2026', 'xPROD-1a']) expect(html(s), s).not.toContain('<a');
  });

  it('with project keys set, links only those projects', () => {
    setLinkContext({ jiraBaseUrl: 'https://acme.atlassian.net', jiraProjectKeys: ['PROD'] });
    expect(html('PROD-1 e CD-22')).toContain('/browse/PROD-1"');
    expect(html('PROD-1 e CD-22')).not.toContain('CD-22</a>');
  });

  it('does not link a key inside a URL or inside a link text', () => {
    setLinkContext({ jiraBaseUrl: 'https://acme.atlassian.net' });
    const out = html('[o ticket PROD-9](https://x.dev/PROD-9) e https://y.dev/browse/PROD-8');
    expect(out.match(/<a /g)).toHaveLength(2);
    expect(out).not.toContain('<a href="https://acme');
  });

  it('links a GitHub reference to the issue/PR', () => {
    expect(html('PR acme/app#1002 aberto')).toContain('<a href="https://github.com/acme/app/issues/1002">acme/app#1002</a>');
  });

  it('links another card (#N) to open it in the Board', () => {
    const out = html('veio do card #305, não de x#1');
    expect(out).toContain('<a href="?card=305" class="card-ref" data-card-id="305">#305</a>');
    expect(out.match(/data-card-id/g)).toHaveLength(1);
  });

  it('links #N to the PR when the card has a GitHub link with that number', () => {
    setCardLinks(['https://github.com/acme/app/pull/1005', 'https://github.com/acme/app/issues/7', 'https://example.com/x/1']);
    const out = html('#1005 (Barueri), #7 e o card #305');
    expect(out).toContain('<a href="https://github.com/acme/app/pull/1005">#1005</a>');
    expect(out).toContain('<a href="https://github.com/acme/app/issues/7">#7</a>');
    expect(out).toContain('data-card-id="305"');
    expect(out).not.toContain('data-card-id="1005"');
  });

  it('keeps #N as a card when two repos share that number, and after the links change', () => {
    setCardLinks(['https://github.com/acme/app/pull/12', 'https://github.com/acme/api/pull/12']);
    expect(html('#12')).toContain('data-card-id="12"');
    setCardLinks(['https://github.com/acme/app/pull/1005']);
    setCardLinks([]);
    expect(html('#1005')).toContain('data-card-id="1005"');
  });

  it('links a Windows path in prose, without the final punctuation', () => {
    const out = html('Salvo em C:\\Users\\ana\\docs\\notas.md.');
    expect(out).toContain('data-local-path="C:\\Users\\ana\\docs\\notas.md"');
    expect(out).toContain('notas.md</a>.');
  });

  it('keeps underscores of a path out of emphasis', () => {
    expect(html('C:/tmp/a_b_c.txt')).toContain('data-local-path="C:/tmp/a_b_c.txt"');
  });

  it('links a path in a code span, also relative and with spaces when absolute', () => {
    expect(html('`src/ui/markdown.ts:12`')).toContain('data-local-path="src/ui/markdown.ts:12"');
    expect(html('`C:\\Users\\x\\meus projetos\\a.md`')).toContain('data-local-path="C:\\Users\\x\\meus projetos\\a.md"');
    expect(html('`specs/finance/`')).toContain('data-local-path="specs/finance/"');
    expect(html('`/c/Users/ana/x.md`')).toContain('data-local-path="/c/Users/ana/x.md"');
  });

  it('leaves code that is not a path as code', () => {
    for (const s of ['`npm test`', '`and/or`', '`package.json`', '`a.b`', '`https://x.dev/a.md`', '`git push origin HEAD:refs/heads/x`']) {
      const out = html(s);
      expect(out, s).toContain('<code>');
      expect(out, s).not.toContain('data-local-path');
    }
  });

  it('turns a markdown link to the disk into a local link', () => {
    expect(html('[o plano](C:/Users/ana/plano.md)')).toContain('data-local-path="C:/Users/ana/plano.md"');
    expect(html('[x](file:///C:/a/b.txt)')).toContain('data-local-path="file:///C:/a/b.txt"');
  });

  it('does not nest a code-span path link inside another link', () => {
    const out = html('[`src/a.ts`](https://x.dev)');
    expect(out).not.toContain('data-local-path');
  });

  it('escapes what goes into the attributes', () => {
    expect(html('`C:\\a\\"x.md`')).not.toContain('data-local-path');
    expect(html('C:\\a\\b&c.md')).toContain('data-local-path="C:\\a\\b&amp;c.md"');
  });

  it('recognizes code paths and disk hrefs', () => {
    expect(codePath('npm run build')).toBeNull();
    expect(codePath('test/x.test.ts')).toBe('test/x.test.ts');
    expect(hrefPath('C:%5CUsers%5Cx')).toBe('C:\\Users\\x');
    expect(hrefPath('https://x.dev')).toBeNull();
  });
});

// Card #449: a PR written as "PR #866" or "ignite#866" opened card 866, which does not exist (card #413).
describe('PR references against card references', () => {
  const IGNITE = 'https://github.com/stays-net/ignite/issues';
  const board = (links: string[] = ['https://github.com/stays-net/ignite/pull/1032', 'https://github.com/stays-net/hdb/pull/2000']) =>
    setBoardRefs({ highestCardId: 450, links });

  afterEach(() => {
    setBoardRefs({});
    setCardLinks([]);
    setLinkContext({});
  });

  it('opens the PR of the card #413 texts, not a card', () => {
    board();
    const out = html('O PR ignite#866 para a `main` está aberto.\n\n- o merge do ignite#1032 (card #428, prazo 04/12)\n- a publicação do app com a branch da reforma (PR #866)');
    expect(out).toContain(`<a href="${IGNITE}/866">ignite#866</a>`);
    expect(out).toContain(`<a href="${IGNITE}/1032">ignite#1032</a>`);
    expect(out).toContain('data-card-id="428"');
    expect(out).toContain(`<a href="${IGNITE}/866">#866</a>`);
    expect(out).not.toContain('data-card-id="866"');
  });

  it('links a short reference by the owner the Board links give, and leaves an unknown one as text', () => {
    board();
    expect(html('hdb#2355 ainda soma')).toContain('<a href="https://github.com/stays-net/hdb/issues/2355">hdb#2355</a>');
    expect(html('(**ignite#866**).')).toContain(`<a href="${IGNITE}/866">ignite#866</a>`);
    const unknown = html('outro#5 e x#1');
    expect(unknown).not.toContain('<a');
  });

  it('learns the owner from a GitHub URL in the same text', () => {
    expect(html('veja https://github.com/acme/widgets/pull/3 e widgets#4')).toContain('<a href="https://github.com/acme/widgets/issues/4">widgets#4</a>');
  });

  it('leaves a short reference as text when two owners have a repository with that name', () => {
    board(['https://github.com/a/app/pull/1', 'https://github.com/b/app/pull/2']);
    expect(html('app#3')).not.toContain('<a');
  });

  it('follows the repository named before in the same block (ignite#1002 ← #1004)', () => {
    board();
    const out = html('PRs ignite#1002 ← #1004 (GISS) ← #1005 e hdb#2000 e #2001');
    expect(out).toContain(`<a href="${IGNITE}/1004">#1004</a>`);
    expect(out).toContain(`<a href="${IGNITE}/1005">#1005</a>`);
    expect(out).toContain('<a href="https://github.com/stays-net/hdb/issues/2001">#2001</a>');
    expect(out).not.toContain('data-card-id');
  });

  it('never opens a card after "PR", "pull request" or "issue"; without a repository it stays text', () => {
    board([]);
    const out = html('PR #12, PRs #13, pull request #14, issue #15 e MR #16');
    expect(out).not.toContain('<a');
  });

  it('keeps a card after "card", and a bare #N up to the highest card', () => {
    board();
    const out = html('ignite#1032 e o card #428; #300 e cartão #12');
    expect(out).toContain('data-card-id="428"');
    expect(out).toContain('data-card-id="300"');
    expect(out).toContain('data-card-id="12"');
  });

  it('takes a #N above the highest card for a PR: of the only repository with it, else text', () => {
    board();
    expect(html('veja #1032')).toContain('<a href="https://github.com/stays-net/ignite/pull/1032">#1032</a>');
    const out = html('veja #999');
    expect(out).not.toContain('<a');
  });

  it("falls back to the card's only repository for a PR #N", () => {
    board();
    setCardLinks([], ['ignite']);
    expect(html('PR #12')).toContain(`<a href="${IGNITE}/12">#12</a>`);
    setCardLinks([], ['ignite', 'hdb']);
    expect(html('PR #12')).not.toContain('<a');
  });

  it('without the Board refs (an older server), a bare #N stays a card', () => {
    expect(html('#866')).toContain('data-card-id="866"');
  });

  it("opens the Board's own card address", () => {
    const out = html('dexm://card/316, [o card](dexm://card/317) e <dexm://card/318>');
    expect(out).toContain('<a href="?card=316" class="card-ref" data-card-id="316">dexm://card/316</a>');
    expect(out).toContain('<a href="?card=317" class="card-ref" data-card-id="317">o card</a>');
    expect(out).toContain('<a href="?card=318" class="card-ref" data-card-id="318">dexm://card/318</a>');
  });

  it('keeps the other kinds of link as they were', () => {
    board();
    setLinkContext({ jiraBaseUrl: 'https://acme.atlassian.net' });
    const out = html('https://github.com/stays-net/ignite/pull/866#issuecomment-1 www.example.com a@b.com PROD-1887 https://example.com/path#428');
    expect(out).toContain('<a href="https://github.com/stays-net/ignite/pull/866#issuecomment-1">');
    expect(out).toContain('<a href="http://www.example.com">');
    expect(out).toContain('<a href="mailto:a@b.com">');
    expect(out).toContain('/browse/PROD-1887"');
    expect(out).toContain('<a href="https://example.com/path#428">');
    expect(out).not.toContain('data-card-id');
  });
});

// Card #449: the Links field of the card opened only URLs, Jira keys and files.
describe('targets of the Links field', () => {
  afterEach(() => {
    setBoardRefs({});
    setCardLinks([]);
    setLinkContext({});
  });

  it('opens each way a link is written', () => {
    setBoardRefs({ highestCardId: 450, links: ['https://github.com/stays-net/ignite/pull/1032'] });
    setLinkContext({ jiraBaseUrl: 'https://acme.atlassian.net' });
    const cases: [string, string, unknown][] = [
      ['pr', 'https://github.com/stays-net/ignite/pull/866', { href: 'https://github.com/stays-net/ignite/pull/866' }],
      ['pr', 'ignite#866', { href: 'https://github.com/stays-net/ignite/issues/866' }],
      ['pr', 'stays-net/hdb#12', { href: 'https://github.com/stays-net/hdb/issues/12' }],
      ['pr', '#1032', { href: 'https://github.com/stays-net/ignite/pull/1032' }],
      ['pr', '#9', null],
      ['pr', 'outro#9', null],
      ['url', 'dexm://card/316', { cardId: 316 }],
      ['url', 'card #379', { cardId: 379 }],
      ['url', '#12', { cardId: 12 }],
      ['url', 'www.example.com', { href: 'https://www.example.com' }],
      ['jira', 'PROD-1887', { href: 'https://acme.atlassian.net/browse/PROD-1887' }],
      ['file', 'C:\\a\\b.md', { path: 'C:\\a\\b.md' }],
      ['file', 'specs/a.md', { path: 'specs/a.md' }],
      ['url', 'C:/x/y.md', { path: 'C:/x/y.md' }],
      ['url', 'file:///C:/x/y.md', { path: 'file:///C:/x/y.md' }],
      ['url', 'texto solto', null],
    ];
    for (const [kind, value, want] of cases) expect(linkTarget(kind, value), `${kind} ${value}`).toEqual(want);
  });
});
