import fs from 'node:fs';
import path from 'node:path';
import { boardHome, expandHome, protectedBranchList } from '../config.js';
import type { AppContext } from '../context.js';
import { nowIso } from '../db/index.js';
import { slugify } from '../runner/worktree.js';
import { copySource, mergedLine, mergeTrees, ownCopies, treeWithout } from './copies.js';
import { git, runCommand, type CmdResult } from './git.js';
import { isBoardEnvKey } from '../shared/brand.js';

/**
 * Public mirror of the Board (D66). The Board's own repository has no remote: the public copy lives
 * in another checkout (`mirrorRepoPath`) whose origin is on GitHub. When a card of the Board reaches
 * "Concluída", what changed in the publish branch since its previous copy, without the excluded paths
 * (DECISIONS.md), is merged in 3 ways into the mirror's base branch (card #722): what only the public
 * branch has, such as what another install of the Board published, stays. The result becomes one commit,
 * is pushed to a `cb/<id>-<slug>` branch and gets a draft PR. With no earlier copy to merge against, the
 * commit is the whole tree, as before card #722. When the gh account can write to the public repository (`mirrorAutoMerge`, card #211; off by default since card #220), the PR
 * is opened ready and merged at once. Everything happens in the mirror's object store: its working tree and checked-out branch stay
 * as they are. Never forced, never to a protected branch.
 */

export interface MirrorOptions {
  run?: (cmd: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv) => Promise<CmdResult>;
  /** Wait between merge attempts (tests use 0). */
  mergeRetryMs?: number;
}

export type MirrorOutcome =
  | { status: 'off' }
  | { status: 'unchanged'; branch: string | null; prUrl: string | null; merged: boolean }
  | { status: 'blocked'; hits: string[] }
  | { status: 'pushed'; branch: string; commit: string; prUrl: string | null; updated: boolean; merged: boolean }
  | { status: 'failed'; message: string };

class MirrorError extends Error {}

const fence = (text: string) => `\n\n\`\`\`\n${text.trim().split('\n').slice(-30).join('\n').replace(/```/g, "'''")}\n\`\`\``;

/** owner/name of a GitHub remote URL (https or ssh), or null. */
export function githubSlug(url: string): string | null {
  const m = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

/** Comma- or line-separated list, blanks dropped. */
export function splitList(value: string | null | undefined): string[] {
  return String(value ?? '')
    .split(/[,\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Lines a diff adds that contain one of the terms (case-insensitive), as `file: line`. A guard for a
 * public repository: a private name that slips into the code stops the push.
 */
export function blockedHits(diff: string, terms: string[], max = 15): string[] {
  const lower = terms.map((t) => t.toLowerCase());
  if (!lower.length) return [];
  const hits: string[] = [];
  let file = '';
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) {
      file = line.replace(/^\+\+\+ (b\/)?/, '');
      continue;
    }
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    const text = line.slice(1);
    const t = text.toLowerCase();
    const term = lower.find((x) => t.includes(x));
    if (term) hits.push(`${file}: ${text.trim().slice(0, 160)} (termo "${term}")`);
    if (hits.length >= max) break;
  }
  return hits;
}

/**
 * Built-in secret rules (card #220), always on, whatever `mirrorBlockTerms` says. Gitleaks style: the
 * shape of a token or key, not a word. Each pattern needs the full body of the credential, so a
 * pattern written in code (`ghp_[A-Za-z0-9]{36}`) or a placeholder (`sk-...`) does not match itself.
 */
export const SECRET_RULES: { name: string; re: RegExp }[] = [
  { name: 'token do GitHub', re: /\bgh[pousr]_[A-Za-z0-9]{36,}/ },
  { name: 'token fino do GitHub', re: /\bgithub_pat_[A-Za-z0-9_]{22,}/ },
  { name: 'chave da Anthropic', re: /(?<![A-Za-z0-9])sk-ant-[A-Za-z0-9_-]{20,}/ },
  { name: 'chave sk- (OpenAI, OpenRouter e similares)', re: /(?<![A-Za-z0-9_-])sk-(?!ant-)[A-Za-z0-9_-]{20,}/ },
  { name: 'token do Slack', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { name: 'chave de acesso da AWS', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: 'chave de API do Google', re: /\bAIza[0-9A-Za-z_-]{35}/ },
  { name: 'chave secreta do Stripe', re: /\b[rs]k_live_[0-9A-Za-z]{20,}/ },
  { name: 'token do Notion', re: /\b(?:secret_[A-Za-z0-9]{43}|ntn_[A-Za-z0-9]{40,})/ },
  { name: 'chave privada', re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/ },
];

/** `.env`, `.env.local`, `prod.env`…, but not the templates that exist to be committed. */
export function isEnvFile(file: string): boolean {
  const base = file.split('/').pop() ?? '';
  if (!/^(?:\.env(?:\..+)?|.+\.env)$/i.test(base)) return false;
  return !/\.(?:example|sample|template|dist|defaults?)$/i.test(base);
}

/** `KEY=value` with a value: what makes a `.env` line a secret. */
const ENV_ASSIGNMENT = /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_.]*\s*=\s*(?!["']?\s*["']?\s*$)\S/;

/** Shows the kind of credential without writing it again in a comment: the first 4 characters and the length. */
function mask(secret: string): string {
  return `${secret.slice(0, 4)}… (${secret.length} caracteres)`;
}

/** Secrets in a piece of text, masked. */
function secretsIn(text: string): { rule: string; masked: string }[] {
  const out: { rule: string; masked: string }[] = [];
  for (const { name, re } of SECRET_RULES) {
    const m = re.exec(text);
    if (m) out.push({ rule: name, masked: mask(m[0]) });
  }
  return out;
}

/**
 * Lines a diff adds that look like a secret, as `file:line: rule (masked)`. Never prints the line:
 * the comment on the card and the publish log must not carry the credential again.
 */
export function secretHits(diff: string, max = 15): string[] {
  const hits: string[] = [];
  let file = '';
  let lineNo = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) {
      file = line.replace(/^\+\+\+ (b\/)?/, '');
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(line);
    if (hunk) {
      lineNo = Number(hunk[1]);
      continue;
    }
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    const text = line.slice(1);
    const where = `${file}:${lineNo}`;
    lineNo++;
    const found = secretsIn(text).map((s) => `${where}: ${s.rule}, \`${s.masked}\``);
    if (!found.length && isEnvFile(file) && !/^\s*#/.test(text) && ENV_ASSIGNMENT.test(text)) {
      found.push(`${where}: variável com valor num arquivo \`.env\` (\`${text.split('=')[0].trim()}\`)`);
    }
    hits.push(...found);
    if (hits.length >= max) return hits.slice(0, max);
  }
  return hits;
}

/** Secrets in a piece of text (PR title). */
export function textSecretHits(label: string, text: string): string[] {
  return secretsIn(text).map((s) => `${label}: ${s.rule}, \`${s.masked}\``);
}

/** The same check on a piece of text (PR title, commit message). */
export function textHits(label: string, text: string, terms: string[]): string[] {
  const t = text.toLowerCase();
  return terms.filter((x) => t.includes(x.toLowerCase())).map((x) => `${label} (termo "${x}")`);
}

export class Mirror {
  private chain: Promise<unknown> = Promise.resolve();
  private run: NonNullable<MirrorOptions['run']>;
  private retryMs: number;

  constructor(
    private ctx: AppContext,
    private selfRepo: () => string | null,
    opts: MirrorOptions = {},
  ) {
    this.run = opts.run ?? runCommand;
    this.retryMs = opts.mergeRetryMs ?? 4000;
  }

  enabled(): boolean {
    return !!String(this.ctx.config.mirrorRepoPath ?? '').trim();
  }

  /** Queues the card; one mirror at a time, in the order the cards were concluded. */
  request(cardId: number): Promise<MirrorOutcome> {
    const p = this.chain.then(() => this.mirrorCard(cardId));
    this.chain = p.catch(() => undefined);
    return p;
  }

  async whenIdle(): Promise<void> {
    await this.chain;
  }

  private log(line: string): void {
    try {
      fs.appendFileSync(path.join(boardHome(), 'publish.log'), `${nowIso()} espelho: ${line}\n`);
    } catch {
      /* logging must never break the mirror */
    }
  }

  private comment(cardId: number, body: string): void {
    try {
      this.ctx.service.addComment(cardId, { author: 'system', bodyMd: body });
    } catch {
      /* the card may have been deleted */
    }
  }

  async mirrorCard(cardId: number): Promise<MirrorOutcome> {
    if (!this.enabled()) return { status: 'off' };
    try {
      const out = await this.doMirror(cardId);
      this.log(`card #${cardId}: ${out.status}`);
      return out;
    } catch (err) {
      const message = err instanceof MirrorError ? err.message : `Falha interna: ${(err as Error).message}`;
      this.log(`card #${cardId}: falhou: ${message}`);
      this.ctx.service.recordEvent(cardId, 'mirror_failed', {}, 'system');
      this.comment(cardId, `O push para o repositório público falhou e nenhum PR foi aberto.\n\n${message}`);
      return { status: 'failed', message };
    }
  }

  /** Environment that authenticates git and gh as `mirrorGhUser`, without switching the active gh account. */
  private async authEnv(mirror: string): Promise<NodeJS.ProcessEnv> {
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    for (const k of Object.keys(env)) if (isBoardEnvKey(k)) delete env[k];
    const user = String(this.ctx.config.mirrorGhUser ?? '').trim();
    if (!user) return env;
    const tok = await this.run('gh', ['auth', 'token', '--user', user], mirror, env);
    const token = tok.out.split('\n').pop()?.trim() ?? '';
    if (!tok.ok || !token) throw new MirrorError(`Não consegui o token do gh da conta \`${user}\` (\`gh auth login\` com ela).${fence(tok.out)}`);
    const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
    // Passed by environment, never on the command line: the token does not show in the process list.
    return {
      ...env,
      GH_TOKEN: token,
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
      GIT_CONFIG_KEY_1: 'credential.helper',
      GIT_CONFIG_VALUE_1: '',
    };
  }

  private async must(label: string, cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
    const r = await this.run(cmd, args, cwd, env);
    if (!r.ok) throw new MirrorError(`${label}: \`${[cmd, ...args].join(' ')}\` falhou.${fence(r.out)}`);
    return r.out;
  }

  private async doMirror(cardId: number): Promise<MirrorOutcome> {
    const { config, service } = this.ctx;
    const card = service.getCard(cardId);
    const self = this.selfRepo();
    if (!self) throw new MirrorError('Não achei o repositório do Board (configure `selfRepoPath`).');
    const mirror = path.resolve(expandHome(String(config.mirrorRepoPath).trim()));
    if (!fs.existsSync(mirror) || !git(mirror, ['rev-parse', '--git-dir']).ok) throw new MirrorError(`\`${mirror}\` não é um repositório git.`);
    // The configured URL, before any insteadOf rewrite: it says which GitHub repository the PR goes to.
    const originUrl = git(mirror, ['config', '--get', 'remote.origin.url']);
    if (!originUrl.ok) throw new MirrorError(`O repositório \`${mirror}\` não tem o remoto \`origin\`.`);
    const slug = githubSlug(originUrl.out);
    const source = config.publishBranch;
    const base = String(config.mirrorBaseBranch ?? '').trim() || 'main';
    const terms = splitList(config.mirrorBlockTerms);
    const env = await this.authEnv(mirror);

    // 1. The public base, fresh.
    await this.must('Atualizar o repositório público', 'git', ['fetch', '--quiet', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`], mirror, env);
    const baseSha = git(mirror, ['rev-parse', `refs/remotes/origin/${base}`]);
    if (!baseSha.ok) throw new MirrorError(`A branch \`${base}\` não existe no \`origin\` do repositório público.`);

    // 2. The Board's publish branch, into a private ref of the mirror (nothing checked out changes).
    const sourceRef = `refs/board/${source}`;
    const fetched = git(mirror, ['fetch', '--quiet', '--no-tags', self, `+refs/heads/${source}:${sourceRef}`]);
    if (!fetched.ok) throw new MirrorError(`Não consegui trazer a \`${source}\` do Board:${fence(fetched.out)}`);
    const sourceSha = git(mirror, ['rev-parse', sourceRef]).out;

    // 3. Its tree without the excluded paths, through a throwaway index.
    const exclude = splitList(config.mirrorExclude);
    const own = treeWithout(mirror, sourceRef, exclude);
    if (!own.tree) throw new MirrorError(own.error);
    const sourceTree = own.tree;

    // 4. The card's branch: reuse it while its PR is open (the new commit goes on top), else a new name.
    const stem = `cb/${card.id}-${slugify(card.title)}`;
    let branch = stem;
    let parent = baseSha.out;
    let openPr: string | null = null;
    for (let n = 2; ; n++) {
      if (protectedBranchList(config.protectedBranches).some((p) => (p.endsWith('*') ? branch.startsWith(p.slice(0, -1)) : branch === p))) {
        throw new MirrorError(`A branch \`${branch}\` é protegida.`);
      }
      const remote = await this.must('Consultar a branch no repositório público', 'git', ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], mirror, env);
      if (!remote.trim()) break;
      const pr = slug ? await this.run('gh', ['pr', 'list', '--repo', slug, '--head', branch, '--state', 'open', '--json', 'url', '--jq', '.[0].url'], mirror, env) : null;
      const url = pr?.ok ? pr.out.trim() : '';
      if (url) {
        await this.must('Trazer a branch do card', 'git', ['fetch', '--quiet', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], mirror, env);
        parent = git(mirror, ['rev-parse', `refs/remotes/origin/${branch}`]).out;
        openPr = url;
        break;
      }
      branch = `${stem}-${n}`;
      if (n > 20) throw new MirrorError(`Branches \`${stem}-*\` demais no repositório público.`);
    }

    // A reused branch behind the public base: the base becomes a second parent of the new commit, so
    // the PR has no conflict.
    const behindBase = parent !== baseSha.out && !git(mirror, ['merge-base', '--is-ancestor', baseSha.out, parent]).ok;
    const parentTree = git(mirror, ['rev-parse', `${parent}^{tree}`]).out;

    // 3-way merge (card #722): only what the Board changed since the base goes over the public branch.
    // With no base, the whole tree, as before: the Board's tree also wins over the base it merges.
    // A reused branch behind the public base is merged over the public base alone: what the branch
    // carried is an earlier copy of the Board, so the Board's changes since the base bring it again,
    // and the branch stays only as the first parent. Merging the branch itself with the public base
    // would conflict for good wherever both changed a line, even after an update.
    const publicTip = behindBase ? baseSha.out : parent;
    const mb = this.copyBase(mirror, sourceRef, [publicTip], baseSha.out, source, exclude);
    let tree = sourceTree;
    /** What the public side has before the Board's changes: the guards scan only what the Board adds over it. */
    const oursTree = mb && behindBase ? git(mirror, ['rev-parse', `${baseSha.out}^{tree}`]).out : parentTree;
    if (mb) {
      const merged = mergeTrees(mirror, mb.tree, oursTree, sourceTree);
      if (!merged.tree) {
        throw new MirrorError(
          `A \`${source}\` do Board e a \`${base}\` pública mudaram as mesmas linhas desde \`${mb.commit.slice(0, 7)}\`${merged.conflicts.length ? ` em: ${merged.conflicts.map((f) => `\`${f}\``).join(', ')}` : ''}. Não enviei nada, para não desfazer o que só a \`${base}\` pública tem. Use Atualizar no Board, que junta a \`${base}\` pública à \`${source}\` (e pede o merge à mão se for preciso), e comente no card para tentar de novo.`,
        );
      }
      tree = merged.tree;
    }
    // Asked only when a PR is about to exist: a blocked push or an unchanged tree without PR never calls gh for it.
    const checkAccess = async () => (config.mirrorAutoMerge && slug ? this.mergeAccess(slug, mirror, env) : null);
    if (parentTree === tree && !behindBase) {
      const where = openPr ? `O PR aberto já tem a \`${source}\` atual: ${openPr}` : `O repositório público (\`${base}\`) já está igual à \`${source}\` do Board.`;
      const access = openPr ? await checkAccess() : null;
      const merged = openPr && access?.method ? await this.mergePr(cardId, openPr, parent, slug as string, access.method, mirror, env) : null;
      this.comment(cardId, [`Nada a enviar ao repositório público. ${where}`, merged?.note].filter(Boolean).join('\n\n'));
      return { status: 'unchanged', branch: openPr ? branch : null, prUrl: openPr, merged: !!merged?.ok };
    }

    // 5. Guards: secrets (built-in, always on), then private terms, in the lines added and the title.
    const title = `Card #${card.id}: ${card.title}`;
    const diffRun = git(mirror, ['diff', '--unified=0', oursTree, tree]);
    // Without the diff there is nothing to scan: failing closed beats pushing unchecked.
    if (!diffRun.ok) throw new MirrorError(`Não consegui gerar o diff para a varredura de segredos:${fence(diffRun.out)}`);
    const diff = diffRun.out;
    const secrets = [...textSecretHits('título do PR', title), ...secretHits(diff)];
    if (secrets.length) {
      service.recordEvent(cardId, 'mirror_blocked', { secrets: secrets.length }, 'system');
      this.comment(
        cardId,
        `Não enviei ao repositório público: o que iria tem cara de segredo (token, chave ou \`.env\` com valor).\n\n${secrets.map((h) => `- ${h}`).join('\n')}\n\nEssa varredura é embutida e não tem lista para editar. Tire o segredo do código (num teste, monte o valor falso por partes) e comente no card para tentar de novo. Se for uma credencial de verdade, troque-a: ela já está no histórico do Board.`,
      );
      return { status: 'blocked', hits: secrets };
    }
    const hits = [...textHits('título do PR', title, terms), ...blockedHits(diff, terms)];
    if (hits.length) {
      service.recordEvent(cardId, 'mirror_blocked', { hits: hits.length }, 'system');
      this.comment(
        cardId,
        `Não enviei ao repositório público: o que iria tem termos da lista \`mirrorBlockTerms\`.\n\n${hits.map((h) => `- ${h}`).join('\n')}\n\nTire os termos do código (ou da lista, em Configurações) e comente no card para tentar de novo.`,
      );
      return { status: 'blocked', hits };
    }

    const access = await checkAccess();

    // 6. Commit (author = the mirror's own git identity) and push, never forced.
    const stat = git(mirror, ['diff', '--stat', oursTree, tree]).out;
    const message = [
      title,
      '',
      `Synced from the Board's ${source} (${sourceSha.slice(0, 7)}).`,
      ...(mb ? [mergedLine(base, mb.commit)] : []),
      ...(behindBase ? ['', mb ? `Also merges ${base} (${baseSha.out.slice(0, 7)}).` : `Also merges ${base} (${baseSha.out.slice(0, 7)}), resolved to the Board's tree.`] : []),
    ].join('\n');
    const parents = behindBase ? ['-p', parent, '-p', baseSha.out] : ['-p', parent];
    // commit-tree ignores commit.gpgsign (measured): sign explicitly when the mirror checkout asks for it,
    // so installs in 'auto' can verify the update (card #225).
    const sign = git(mirror, ['config', '--bool', '--get', 'commit.gpgsign']).out === 'true' ? ['-S'] : [];
    const commit = await this.must('Criar o commit', 'git', ['commit-tree', ...sign, tree, ...parents, '-m', message], mirror, env);
    const sha = commit.trim().split('\n').pop() as string;
    await this.must('Push', 'git', ['push', '--quiet', 'origin', `${sha}:refs/heads/${branch}`], mirror, env);
    service.recordEvent(cardId, 'mirrored', { branch, commit: sha, source: sourceSha }, 'system');

    // 7. The PR.
    let prUrl = openPr;
    if (!prUrl && slug) {
      const body = [
        `${title}`,
        '',
        `${mb ? `Changes of the Board's \`${source}\` (${sourceSha.slice(0, 7)}) since ${mb.commit.slice(0, 7)}, merged into \`${base}\`` : `Tree of the Board's \`${source}\` (${sourceSha.slice(0, 7)})`}${exclude.length ? `, without ${exclude.map((p) => `\`${p}\``).join(', ')}` : ''}.`,
        '',
        '```',
        stat,
        '```',
      ].join('\n');
      // Draft only when it will wait for someone: a PR about to be merged skips that step.
      const draft = access?.method ? [] : ['--draft'];
      const pr = await this.run('gh', ['pr', 'create', '--repo', slug, '--base', base, '--head', branch, ...draft, '--title', title, '--body', body], mirror, env);
      if (!pr.ok) {
        this.comment(cardId, `Push feito na branch \`${branch}\` (\`${sha.slice(0, 7)}\`) do repositório público, mas o PR não abriu.${fence(pr.out)}`);
        return { status: 'pushed', branch, commit: sha, prUrl: null, updated: false, merged: false };
      }
      prUrl = /https:\/\/\S+/.exec(pr.out)?.[0] ?? null;
    }
    const merged = prUrl && access?.method ? await this.mergePr(cardId, prUrl, sha, slug as string, access.method, mirror, env) : null;
    if (prUrl) {
      try {
        const kind = merged?.ok ? 'mesclado' : access?.method ? 'aberto' : 'rascunho';
        service.addLink(cardId, { kind: 'pr', value: prUrl, title: `PR (${kind}) no repositório público` }, 'system');
      } catch {
        /* the card may have been deleted */
      }
    }
    const opened = access?.method ? 'PR aberto' : 'PR aberto em rascunho';
    const lines = [
      openPr
        ? `Repositório público atualizado: novo commit \`${sha.slice(0, 7)}\` na branch \`${branch}\`, no PR que já estava aberto: ${openPr}`
        : `Push feito para o repositório público na branch \`${branch}\` (\`${sha.slice(0, 7)}\`)${prUrl ? ` e ${opened}: ${prUrl}` : slug ? '' : '; o \`origin\` não é do GitHub, então não abri PR'}.`,
      mb
        ? `São as mudanças da \`${source}\` do Board (\`${sourceSha.slice(0, 7)}\`) desde \`${mb.commit.slice(0, 7)}\`, mescladas na \`${base}\` pública: inclui o que outros cards publicaram e ainda não estava lá, e o que só a \`${base}\` pública tem continua lá.`
        : `É a \`${source}\` do Board (\`${sourceSha.slice(0, 7)}\`) inteira sobre a \`${base}\` pública: inclui o que outros cards publicaram e ainda não estava lá.`,
      behindBase
        ? `A \`${base}\` pública tinha andado desde que a branch foi aberta: o commit também a mescla (\`${baseSha.out.slice(0, 7)}\`)${mb ? '.' : ', com a árvore do Board valendo nos conflitos.'}`
        : null,
      merged?.note ?? (prUrl && access && !access.method ? access.why : null),
      fence(stat).trim(),
    ];
    this.comment(cardId, lines.filter(Boolean).join('\n\n'));
    return { status: 'pushed', branch, commit: sha, prUrl, updated: !!openPr, merged: !!merged?.ok };
  }

  /**
   * Base of the 3-way merge of the Board's tree into the public branch (card #722), or null for the whole
   * tree (no earlier copy of this Board there, as in the first one). Of the two candidates, the newer:
   * - the latest public commit the Board's branch has merged (an update, D151): its tree is what both
   *   sides agree on, conflicts the update resolved included;
   * - the Board's commit behind its newest copy in `tips`, without the excluded paths, when no update
   *   took that copy in yet.
   */
  private copyBase(mirror: string, sourceRef: string, tips: string[], publicBase: string, source: string, exclude: string[]): { commit: string; tree: string } | null {
    const [copy] = ownCopies(mirror, tips, source, exclude, { ref: sourceRef, limit: 1 });
    const merged = git(mirror, ['merge-base', sourceRef, publicBase]);
    if (merged.ok && merged.out && (!copy || git(mirror, ['merge-base', '--is-ancestor', copy, merged.out]).ok)) {
      const tree = git(mirror, ['rev-parse', `${merged.out}^{tree}`]);
      if (tree.ok) return { commit: merged.out, tree: tree.out };
    }
    if (!copy) return null;
    const from = copySource(mirror, copy);
    if (!from) return null;
    const tree = treeWithout(mirror, from, exclude);
    if (!tree.tree) throw new MirrorError(tree.error);
    return { commit: from, tree: tree.tree };
  }

  /**
   * Whether the gh account may merge into the public repository, and how (card #211). `method` is
   * null when it cannot: no write permission, no merge method allowed, or the check itself failed.
   */
  private async mergeAccess(slug: string, cwd: string, env: NodeJS.ProcessEnv): Promise<{ method: MergeMethod | null; why: string }> {
    const r = await this.run('gh', ['api', `repos/${slug}`, '--jq', '{p: .permissions, m: .allow_merge_commit, s: .allow_squash_merge, r: .allow_rebase_merge}'], cwd, env);
    let info: { p?: Record<string, boolean> | null; m?: boolean | null; s?: boolean | null; r?: boolean | null };
    try {
      if (!r.ok) throw new Error();
      info = JSON.parse(r.out.split('\n').pop() as string);
    } catch {
      return { method: null, why: `Não mesclei: não consegui ler a permissão da conta no \`${slug}\`, então o PR ficou em rascunho.${fence(r.out)}` };
    }
    const p = info.p ?? {};
    if (!p.push && !p.maintain && !p.admin) return { method: null, why: `Não mesclei: a conta não tem escrita no \`${slug}\`, então o PR ficou em rascunho para quem tem.` };
    const method = pickMergeMethod(info);
    if (!method) return { method: null, why: `Não mesclei: o \`${slug}\` não aceita nenhum tipo de merge de PR.` };
    return { method, why: '' };
  }

  /** Takes the PR out of draft and merges it, pinned to the commit just pushed. */
  private async mergePr(
    cardId: number,
    url: string,
    head: string,
    slug: string,
    method: MergeMethod,
    cwd: string,
    env: NodeJS.ProcessEnv,
  ): Promise<{ ok: boolean; note: string }> {
    const view = await this.run('gh', ['pr', 'view', url, '--repo', slug, '--json', 'isDraft', '--jq', '.isDraft'], cwd, env);
    if (view.ok && view.out.trim().split('\n').pop() === 'true') {
      const ready = await this.run('gh', ['pr', 'ready', url, '--repo', slug], cwd, env);
      if (!ready.ok) return { ok: false, note: `Não mesclei: o PR não saiu do rascunho.${fence(ready.out)}` };
    }
    // GitHub computes mergeability in the background: right after the push it can still say "not mergeable".
    let out = '';
    for (let attempt = 1; attempt <= MERGE_ATTEMPTS; attempt++) {
      const r = await this.run('gh', ['pr', 'merge', url, '--repo', slug, `--${method}`, '--match-head-commit', head], cwd, env);
      if (r.ok) {
        this.ctx.service.recordEvent(cardId, 'mirror_merged', { url, head, method }, 'system');
        return { ok: true, note: `PR mesclado na hora (merge ${MERGE_LABEL[method]}), porque a conta tem escrita no \`${slug}\`.` };
      }
      out = r.out;
      if (attempt < MERGE_ATTEMPTS) await new Promise((res) => setTimeout(res, this.retryMs));
    }
    this.ctx.service.recordEvent(cardId, 'mirror_merge_failed', { url, head }, 'system');
    return { ok: false, note: `O PR ficou aberto: o merge falhou ${MERGE_ATTEMPTS} vezes. Mescle à mão em ${url}.${fence(out)}` };
  }
}

export type MergeMethod = 'merge' | 'squash' | 'rebase';
const MERGE_ATTEMPTS = 3;
const MERGE_LABEL: Record<MergeMethod, string> = { merge: 'com commit de merge', squash: 'squash', rebase: 'rebase' };

/**
 * Merge commit first, as the public history has been merged by hand so far; squash or rebase only
 * when the repository forbids it. A field GitHub left out (null) counts as allowed.
 */
export function pickMergeMethod(info: { m?: boolean | null; s?: boolean | null; r?: boolean | null }): MergeMethod | null {
  if (info.m !== false) return 'merge';
  if (info.s !== false) return 'squash';
  if (info.r !== false) return 'rebase';
  return null;
}
