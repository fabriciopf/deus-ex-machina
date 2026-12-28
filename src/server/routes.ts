import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { expandHome, saveConfig, tokenWeightsOf } from '../config.js';
import { launchDetached, openCommand, resolveOpenTarget, vscodeCommand } from '../service/open-path.js';
import type { AppContext } from '../context.js';
import { runDoctor } from '../doctor.js';
import { transcriptItems } from '../runner/stream.js';
import { handleHook, type HookInput } from '../hooks/handler.js';
import type { Importer } from '../importer/importer.js';
import { hooksStatus, installHooks, setCleanupPeriodDays, uninstallHooks } from '../hooks/install.js';
import { discoverApps } from '../service/apps.js';
import { flowHistory } from '../service/flow.js';
import { interpretRequest } from '../service/automation-nl.js';
import { automationsOf } from '../service/automations.js';
import { registerImages } from './images.js';
import { runnerState, type AgentLaneRuntime } from '../service/runner-state.js';
import { RuleError } from '../service/rules.js';
import type { CardInput, CardPatch } from '../service/board.js';
import type { Status } from '../shared/domain.js';
import { callbackPage, clearOpenRouterKey, finishOpenRouterLogin, listOpenRouterModels, openRouterStatus, saveOpenRouterKey, startOpenRouterLogin } from '../providers/openrouter.js';
import { ollamaStatus } from '../providers/ollama.js';
import { listClaudeModels } from '../providers/claude-models.js';

type Params = { id: string };
type Body = Record<string, any>;

const num = (v: unknown) => {
  const n = Number(v);
  if (!Number.isFinite(n)) throw new RuleError('invalid_id', `Id inválido: ${String(v)}`, 400);
  return n;
};

/** Opens a program on the user's machine; a failure reaches the screen instead of passing for "opening" (card #195). */
async function launch(cmd: string, args: string[]): Promise<void> {
  try {
    await launchDetached(cmd, args);
  } catch (err) {
    throw new RuleError('open_failed', `Não foi possível abrir com "${cmd}": ${(err as Error).message}`, 500);
  }
}

export function isPaused(ctx: AppContext): boolean {
  return ctx.runner ? ctx.runner.isPaused() : ctx.service.getSetting('runnerPaused', false);
}

export async function registerApi(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const s = ctx.service;

  app.setErrorHandler((err: any, _req, reply: FastifyReply) => {
    if (err instanceof RuleError) return reply.code(err.httpStatus).send({ error: err.code, message: err.message });
    if (err.validation) return reply.code(400).send({ error: 'invalid_request', message: err.message });
    reply.log.error(err);
    return reply.code(500).send({ error: 'internal', message: err.message ?? String(err) });
  });

  registerImages(app);

  // ---------- board ----------

  app.get('/api/board', async (req) => {
    const q = req.query as Record<string, string | undefined>;
    return {
      cards: s.listCards({ includeArchived: false, onlyArchived: q.archived === '1' }),
      apps: s.listApps(true),
      labels: s.listLabels(),
      repositories: s.listRepositories(),
      // Archived cards included: a #N up to it can be a card, above it is a PR (card #449).
      highestCardId: Number((ctx.db.prepare('SELECT MAX(id) AS m FROM cards').get() as { m: number | null } | undefined)?.m ?? 0),
      runner: runnerState(ctx.db, isPaused(ctx), ctx.runner?.concurrency?.(), ctx.config, agyRuntime(ctx)),
      // The cover of a card without its own agent shows this one (D98).
      defaultAgent: ctx.config.defaultAgent,
      usage: ctx.usage?.get() ?? null,
      codexUsage: ctx.usage?.getCodex() ?? null,
      agenda: ctx.agenda?.get() ?? null,
      slack: ctx.slack?.get() ?? null,
      mail: ctx.mail?.get() ?? null,
      publish: ctx.publisher?.state() ?? null,
      selfUpdate: ctx.selfUpdate?.state() ?? null,
      branches: ctx.branches?.snapshot() ?? {},
    };
  });

  // History of the lists for the "Acompanhamento" view (card #408); the view computes the series. The
  // tokens of the runs and the plan limit estimated from them come along (card #643).
  app.get('/api/flow', async () => flowHistory(ctx.db, { weights: ctx.service.tokenWeights, usage: ctx.usage?.get() ?? null }));

  // ---------- publication of the Board itself (D42) ----------

  const publisher = () => {
    if (!ctx.publisher) throw new RuleError('publisher_off', 'A publicação do Board não está ativa.', 409);
    return ctx.publisher;
  };

  app.get('/api/publish', async () => publisher().state());

  app.post('/api/publish/now', async () => {
    publisher().publishNow();
    return publisher().state();
  });

  app.post<{ Params: Params }>('/api/publish/:id/retry', async (req) => {
    publisher().retry(num(req.params.id));
    return publisher().state();
  });

  // ---------- update of the Board from its git remote (D89) ----------

  const selfUpdate = () => {
    if (!ctx.selfUpdate) throw new RuleError('self_update_off', 'A atualização do Board não está ativa neste processo.', 409);
    return ctx.selfUpdate;
  };

  app.get('/api/self-update', async () => selfUpdate().state());

  /** "Verificar agora": fetches the remote and answers with what is new. */
  app.post('/api/self-update/check', async () => selfUpdate().check());

  /** "Atualizar": starts in the background; the strip follows the phases. */
  app.post('/api/self-update/apply', async () => {
    selfUpdate().begin();
    return selfUpdate().state();
  });

  app.get('/api/runner', async () => runnerState(ctx.db, isPaused(ctx), ctx.runner?.concurrency?.(), ctx.config, agyRuntime(ctx)));

  app.post('/api/runner/pause', async (req) => {
    const paused = !!(req.body as Body)?.paused;
    if (ctx.runner) ctx.runner.setPaused(paused);
    else s.setSetting('runnerPaused', paused);
    ctx.bus.publish({ type: 'runner.changed' });
    return runnerState(ctx.db, isPaused(ctx), ctx.runner?.concurrency?.(), ctx.config, agyRuntime(ctx));
  });

  // ---------- cards ----------

  app.get<{ Params: Params }>('/api/cards/:id', async (req) => {
    const detail = s.getCardDetail(num(req.params.id));
    return { ...detail, openQuestion: s.lastQuestion(detail.card.id), branchStatus: (await ctx.branches?.one(detail.card.id)) ?? null };
  });

  app.post('/api/cards', async (req) => {
    const b = (req.body ?? {}) as Body;
    const input: CardInput = {
      title: b.title,
      descriptionMd: b.descriptionMd,
      status: b.status as Status | undefined,
      owner: b.owner,
      appId: b.appId ?? null,
      priority: b.priority,
      dueDate: b.dueDate ?? null,
      repoPath: b.repoPath ?? null,
      baseBranch: b.baseBranch ?? null,
      baseCardId: b.baseCardId ?? null,
      labelIds: Array.isArray(b.labelIds) ? b.labelIds.map(Number) : [],
      repositoryIds: Array.isArray(b.repositoryIds) ? b.repositoryIds.map(Number) : [],
    };
    const card = s.createCard(input, 'user', 'manual');
    if (card.status === 'ready') ctx.runner?.nudge();
    return card;
  });

  app.patch<{ Params: Params }>('/api/cards/:id', async (req) => s.updateCard(num(req.params.id), (req.body ?? {}) as CardPatch, 'user'));

  app.post<{ Params: Params }>('/api/cards/:id/move', async (req) => {
    const b = (req.body ?? {}) as Body;
    const card = s.moveCard(
      num(req.params.id),
      { status: b.status, position: b.position === undefined ? undefined : Number(b.position), reason: b.reason },
      'user',
    );
    if (card.status === 'ready') ctx.runner?.nudge();
    return card;
  });

  app.post<{ Params: Params }>('/api/cards/:id/archive', async (req) => s.setArchived(num(req.params.id), (req.body as Body)?.archived !== false, 'user'));

  app.put<{ Params: Params }>('/api/cards/:id/labels', async (req) =>
    s.setLabels(num(req.params.id), ((req.body as Body)?.labelIds ?? []).map(Number), 'user'),
  );

  app.put<{ Params: Params }>('/api/cards/:id/repositories', async (req) =>
    s.setRepositories(num(req.params.id), ((req.body as Body)?.repositoryIds ?? []).map(Number), 'user'),
  );

  app.post<{ Params: Params }>('/api/cards/:id/comments', async (req) => {
    const { comment, card } = s.addUserComment(num(req.params.id), (req.body as Body)?.body ?? '');
    if (card.status === 'ready') ctx.runner?.nudge();
    return comment;
  });

  app.post<{ Params: Params }>('/api/cards/:id/checklist', async (req) => s.addChecklistItem(num(req.params.id), (req.body as Body)?.text ?? '', 'user'));
  app.patch<{ Params: Params }>('/api/checklist/:id', async (req) => s.updateChecklistItem(num(req.params.id), (req.body ?? {}) as Body, 'user'));
  app.delete<{ Params: Params }>('/api/checklist/:id', async (req) => {
    s.deleteChecklistItem(num(req.params.id), 'user');
    return { ok: true };
  });

  app.post<{ Params: Params }>('/api/cards/:id/links', async (req) => {
    const b = (req.body ?? {}) as Body;
    return s.addLink(num(req.params.id), { kind: b.kind, value: b.value, title: b.title }, 'user');
  });
  app.delete<{ Params: { id: string; index: string } }>('/api/cards/:id/links/:index', async (req) =>
    s.removeLink(num(req.params.id), num(req.params.index), 'user'),
  );

  // ---------- flow actions ----------

  app.post<{ Params: Params }>('/api/cards/:id/send-to-claude', async (req) => {
    const card = s.sendToClaude(num(req.params.id), 'user');
    ctx.runner?.nudge();
    return card;
  });
  app.post<{ Params: Params }>('/api/cards/:id/reply', async (req) => {
    const card = s.reply(num(req.params.id), (req.body as Body)?.text ?? '');
    ctx.runner?.nudge();
    return card;
  });
  app.post<{ Params: Params }>('/api/cards/:id/adjust', async (req) => {
    const card = s.requestAdjustments(num(req.params.id), (req.body as Body)?.text ?? '');
    ctx.runner?.nudge();
    return card;
  });
  app.post<{ Params: Params }>('/api/cards/:id/seen', async (req) => s.markSeen(num(req.params.id)));
  // ---------- project contract (.dexm/project.yml, card #121) ----------

  const project = () => {
    if (!ctx.project) throw new RuleError('project_off', 'O contrato de projeto não está ativo neste servidor.', 409);
    return ctx.project;
  };
  app.get<{ Params: Params }>('/api/cards/:id/project', async (req) => project().info(num(req.params.id)));
  app.post<{ Params: Params }>('/api/cards/:id/preview', async (req) => {
    const card = s.getCard(num(req.params.id));
    if (card.status !== 'review') throw new RuleError('wrong_status', 'O "Testar" é para um card em "Em revisão".');
    return project().preview(card.id);
  });
  app.post('/api/project/sweep', async () => project().sweep());

  // Approving goes through the merge queue when the card's project has autoMerge on (card #122).
  app.post<{ Params: Params }>('/api/cards/:id/approve', async (req) => (ctx.mergeQueue ? ctx.mergeQueue.approve(num(req.params.id)) : s.approve(num(req.params.id))));
  // The card's merge button (card #178): the branch goes to the base without the card being approved.
  app.post<{ Params: Params }>('/api/cards/:id/merge', async (req) => {
    if (!ctx.mergeQueue) throw new RuleError('merge_queue_off', 'A fila de merge não está ativa neste servidor.', 409);
    return ctx.mergeQueue.mergeNow(num(req.params.id));
  });
  app.post<{ Params: Params }>('/api/cards/:id/merge-cancel', async (req) => {
    if (!ctx.mergeQueue) throw new RuleError('merge_queue_off', 'A fila de merge não está ativa neste servidor.', 409);
    return ctx.mergeQueue.cancel(num(req.params.id));
  });
  app.post<{ Params: Params }>('/api/cards/:id/retry', async (req) => {
    const card = s.retry(num(req.params.id));
    ctx.runner?.nudge();
    return card;
  });
  app.post<{ Params: Params }>('/api/cards/:id/stop', async (req) => {
    if (!ctx.runner) throw new RuleError('runner_off', 'O runner não está ativo.');
    return { stopped: await ctx.runner.stop(num(req.params.id)) };
  });

  app.post<{ Params: Params }>('/api/cards/:id/open-vscode', async (req) => {
    const detail = s.getCardDetail(num(req.params.id));
    const dir = detail.card.worktreePath ?? detail.executions.at(-1)?.cwd ?? null;
    if (!dir || !fs.existsSync(dir)) throw new RuleError('no_workdir', 'Este card ainda não tem pasta de trabalho.', 404);
    const code = vscodeCommand();
    if (!code) throw new RuleError('open_failed', 'O VS Code não foi encontrado neste computador.', 500);
    await launch(code, [dir]);
    return { ok: true, dir };
  });

  // A local path written in a card's text (card #309): a file opens in VS Code, a folder in the file
  // manager. A relative path is looked up in the card's folders, then in the workspace.
  app.post('/api/open-path', async (req) => {
    const body = (req.body ?? {}) as Body;
    const raw = String(body.path ?? '');
    const dirs: (string | null | undefined)[] = [];
    if (body.cardId !== undefined && body.cardId !== null) {
      const detail = s.getCardDetail(num(body.cardId));
      const card = detail.card;
      dirs.push(card.worktreePath, detail.executions.at(-1)?.cwd, card.repoPath);
      if (card.appId) dirs.push(s.listApps(true).find((a) => a.id === card.appId)?.path);
    }
    dirs.push(ctx.config.workspaceDir ? path.resolve(expandHome(ctx.config.workspaceDir)) : null);
    const target = resolveOpenTarget(raw, dirs);
    if (!target) throw new RuleError('path_not_found', `Caminho não encontrado: ${raw}`, 404);
    const { cmd, args } = openCommand(target);
    await launch(cmd, args);
    return { ok: true, path: target.path, kind: target.kind };
  });

  app.get<{ Params: Params }>('/api/executions/:id/transcript', async (req) => {
    const row = ctx.db.prepare('SELECT transcript_path FROM executions WHERE id = ?').get(num(req.params.id)) as { transcript_path: string | null } | undefined;
    if (!row) throw new RuleError('not_found', 'Execução não existe.', 404);
    if (!row.transcript_path || !fs.existsSync(row.transcript_path)) {
      throw new RuleError('no_transcript', 'O transcript desta execução não existe mais (retenção ou execução sem saída).', 404);
    }
    return { items: transcriptItems(fs.readFileSync(row.transcript_path, 'utf8')) };
  });

  // ---------- apps & labels ----------

  app.get('/api/apps', async () => s.listApps(true));
  app.get('/api/apps/discover', async () => discoverApps(ctx.config.workspaceDir, s.listApps(true)));
  app.post('/api/apps', async (req) => s.createApp((req.body ?? {}) as any));
  app.patch<{ Params: Params }>('/api/apps/:id', async (req) => s.updateApp(num(req.params.id), (req.body ?? {}) as Body));
  app.get('/api/labels', async () => s.listLabels());
  app.post('/api/labels', async (req) => s.createLabel((req.body ?? {}) as any));
  app.patch<{ Params: Params }>('/api/labels/:id', async (req) => s.updateLabel(num(req.params.id), (req.body ?? {}) as Body));
  app.delete<{ Params: Params }>('/api/labels/:id', async (req) => {
    s.deleteLabel(num(req.params.id));
    return { ok: true };
  });
  app.get('/api/repositories', async () => s.listRepositories());
  app.post('/api/repositories', async (req) => s.createRepository((req.body ?? {}) as any));
  app.patch<{ Params: Params }>('/api/repositories/:id', async (req) => s.updateRepository(num(req.params.id), (req.body ?? {}) as Body));
  app.delete<{ Params: Params }>('/api/repositories/:id', async (req) => {
    s.deleteRepository(num(req.params.id));
    return { ok: true };
  });

  // ---------- automations (D72) ----------

  const automations = () => automationsOf(ctx);
  const listAutomations = () => ({ automations: automations().list(), checkingId: ctx.automationEngine?.checkingId() ?? null, runs: automations().listRuns(50) });

  app.get('/api/automations', async () => listAutomations());
  // Reads a request in plain words without saving it: the screen shows what was understood.
  app.post('/api/automations/interpret', async (req) => interpretRequest(ctx.config, String((req.body as Body)?.text ?? ''), s.listApps()));
  app.post('/api/automations', async (req) => {
    const b = (req.body ?? {}) as Body;
    const request = String(b.request ?? '').trim();
    const { draft, by } = b.draft ? { draft: b.draft, by: 'given' } : await interpretRequest(ctx.config, request, s.listApps());
    return { automation: automations().create({ request, draft, enabled: b.enabled }), by };
  });
  app.patch<{ Params: Params }>('/api/automations/:id', async (req) => {
    const id = num(req.params.id);
    const b = (req.body ?? {}) as Body;
    let draft = b.draft;
    let by = draft ? 'given' : null;
    // Edit in two fields (card #380): the instruction is taken as written; only a new "when" is read again.
    if (!draft && (typeof b.when === 'string' || typeof b.instruction === 'string')) {
      const cur = automations().get(id);
      const instruction = typeof b.instruction === 'string' && b.instruction.trim() ? b.instruction.trim() : cur.instruction;
      const when = typeof b.when === 'string' ? b.when.trim() : '';
      if (when) {
        const read = await interpretRequest(ctx.config, `${when}, ${instruction}`, s.listApps());
        draft = { ...read.draft, instruction, appId: cur.appId, priority: cur.priority };
        by = read.by;
      } else {
        draft = { name: cur.name, instruction, trigger: cur.trigger, appId: cur.appId, priority: cur.priority };
        by = 'given';
      }
    }
    // New words without a draft: read them again.
    if (!draft && typeof b.request === 'string' && b.request.trim() !== automations().get(id).request) {
      ({ draft, by } = await interpretRequest(ctx.config, b.request, s.listApps()));
    }
    const automation = automations().update(id, { request: b.request, draft, enabled: b.enabled, appId: b.appId, priority: b.priority });
    return { automation, by };
  });
  app.delete<{ Params: Params }>('/api/automations/:id', async (req) => {
    automations().delete(num(req.params.id));
    return { ok: true };
  });
  // "Rodar agora": a watch looks at its source; the others create their card.
  app.post<{ Params: Params }>('/api/automations/:id/run', async (req) => {
    const id = num(req.params.id);
    const a = automations().get(id);
    if (a.trigger.kind === 'watch') {
      if (!ctx.automationEngine) throw new RuleError('engine_off', 'As verificações só rodam com o Board iniciado por "dexm start".', 409);
      const r = await ctx.automationEngine.check(id);
      return { cardIds: r.created, error: r.error ?? null };
    }
    const r = automations().fire(id, 'manual');
    return { cardIds: r.card ? [r.card.id] : [], error: r.skipped ?? null };
  });
  app.post<{ Params: Params }>('/api/automations/:id/rotate-token', async (req) => automations().rotateToken(num(req.params.id)));
  // The automation's URL, for n8n, scripts and other systems. The token is the only key: no other route needed.
  app.post<{ Params: { token: string } }>('/api/automations/hook/:token', async (req, reply) => {
    const a = automations().byToken(req.params.token);
    if (!a) return reply.code(404).send({ error: 'not_found', message: 'URL de automação desconhecida.' });
    if (!a.enabled) return reply.code(409).send({ error: 'disabled', message: `A automação "${a.name}" está desligada.` });
    const r = automations().fire(a.id, 'webhook', { payload: req.body });
    return { ok: true, cardId: r.card?.id ?? null };
  });

  // ---------- config & doctor ----------

  app.get('/api/config', async () => ctx.config);
  app.patch('/api/config', async (req) => {
    const before = ctx.config;
    try {
      // The port the server listens on is fixed at start; keep the live value.
      ctx.config = { ...saveConfig(ctx.config, (req.body ?? {}) as Body), port: ctx.config.port, host: ctx.config.host };
      s.tokenWeights = tokenWeightsOf(ctx.config);
    } catch (err) {
      throw new RuleError('invalid_config', (err as Error).message, 400);
    }
    // Turning the update on, or pointing it at another branch, checks right away instead of in hours (D89).
    const c = ctx.config;
    const updateChanged = c.selfUpdate !== before.selfUpdate || c.selfUpdateSource !== before.selfUpdateSource || c.selfUpdateAuthors !== before.selfUpdateAuthors || c.mirrorRepoPath !== before.mirrorRepoPath;
    if (updateChanged && c.selfUpdate !== 'off') void ctx.selfUpdate?.check().catch(() => undefined);
    else if (updateChanged) ctx.bus.publish({ type: 'self-update.changed' });
    ctx.runner?.reschedule?.();
    ctx.runner?.nudge();
    ctx.bus.publish({ type: 'runner.changed' });
    return ctx.config;
  });
  app.get('/api/doctor', async () => ({ checks: await runDoctor(ctx.config, { checkPort: false }) }));

  // ---------- providers (D143): OpenRouter by OAuth, a local Ollama ----------

  // The key never leaves the server: the screen gets only whether there is one and its last 4 characters.
  app.get('/api/providers/openrouter', async () => openRouterStatus());
  app.post('/api/providers/openrouter/login', async (req) => {
    // Back to the address the browser used. OpenRouter takes an http callback only on localhost, so the
    // loopback IPs go back as "localhost" (the Board answers on both).
    const host = String(req.headers.host ?? `127.0.0.1:${ctx.config.port}`).replace(/^(127\.0\.0\.1|\[::1\])(?=:|$)/, 'localhost');
    try {
      const { url, callbackUrl } = startOpenRouterLogin(`${req.protocol}://${host}`);
      return { url, callbackUrl };
    } catch (err) {
      throw new RuleError('openrouter_login', (err as Error).message, 400);
    }
  });
  // Open route (session.ts): OpenRouter's redirect is a cross-site navigation, which carries no
  // SameSite=Strict cookie. The one-time state in the path, drawn by the login above, is the key.
  app.get<{ Params: { state: string } }>('/api/providers/openrouter/callback/:state', async (req, reply) => {
    const code = String((req.query as Record<string, unknown>)?.code ?? '');
    reply.type('text/html; charset=utf-8').header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer');
    try {
      await finishOpenRouterLogin(req.params.state, code);
      ctx.bus.publish({ type: 'runner.changed' });
      return callbackPage(true, 'A chave ficou guardada no Board. Os cards com o agente OpenRouter já podem rodar. Esta aba fecha sozinha.');
    } catch (err) {
      reply.code(400);
      return callbackPage(false, (err as Error).message);
    }
  });
  app.put('/api/providers/openrouter/key', async (req) => {
    try {
      saveOpenRouterKey(String((req.body as Body)?.key ?? ''), 'manual');
    } catch (err) {
      throw new RuleError('openrouter_key', (err as Error).message, 400);
    }
    return openRouterStatus();
  });
  app.delete('/api/providers/openrouter', async () => {
    clearOpenRouterKey();
    return openRouterStatus();
  });
  app.get('/api/providers/openrouter/models', async () => {
    try {
      return { models: await listOpenRouterModels() };
    } catch (err) {
      throw new RuleError('openrouter_models', (err as Error).message, 400);
    }
  });
  // New Claude models show up on their own (card #169); empty when offline.
  app.get('/api/providers/claude/models', async () => ({ models: await listClaudeModels() }));
  app.get('/api/providers/ollama', async () => ollamaStatus(ctx.config.ollamaUrl));

  // ---------- import & triage ----------

  const importer = () => {
    if (!ctx.importer) throw new RuleError('importer_off', 'Importador indisponível.');
    return ctx.importer as unknown as Importer;
  };
  const ids = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);

  app.post('/api/import/scan', async (req) => importer().scan({ createTriage: (req.body as Body)?.createTriage !== false }));
  app.get('/api/import/sessions', async (req) => {
    const q = req.query as Record<string, string | undefined>;
    return importer().list({ filter: (q.filter as any) ?? 'all', text: q.text, limit: 1000 });
  });
  app.post('/api/import/estimate', async (req) => importer().estimate(ids((req.body as Body)?.sessionIds)));
  app.post('/api/import/classify', async (req) => {
    const b = (req.body ?? {}) as Body;
    return importer().classify({ sessionIds: ids(b.sessionIds), confirm: b.confirm === true });
  });
  app.post('/api/import/triage', async (req) => ({ cardIds: importer().sendToTriage(ids((req.body as Body)?.sessionIds)) }));
  app.post('/api/import/ignore', async (req) => {
    importer().ignoreSessions(ids((req.body as Body)?.sessionIds));
    return { ok: true };
  });
  app.post<{ Params: Params }>('/api/triage/:id/accept', async (req) => {
    importer().acceptTriage(num(req.params.id), (req.body as Body)?.status);
    ctx.runner?.nudge();
    return s.getCard(num(req.params.id));
  });
  app.post<{ Params: Params }>('/api/triage/:id/ignore', async (req) => {
    importer().ignoreTriage(num(req.params.id));
    return { ok: true };
  });
  app.post('/api/triage/batch', async (req) => {
    const b = (req.body ?? {}) as Body;
    if (b.action !== 'accept' && b.action !== 'ignore') throw new RuleError('invalid_action', 'Ação: accept ou ignore.', 400);
    const count = importer().batchTriage({
      action: b.action,
      cardIds: Array.isArray(b.cardIds) ? b.cardIds.map(Number) : undefined,
      minConfidence: b.minConfidence === undefined || b.minConfidence === '' ? undefined : Number(b.minConfidence),
    });
    ctx.runner?.nudge();
    return { count };
  });

  // ---------- Claude Code hooks ----------

  app.post<{ Params: { event: string } }>('/api/hooks/:event', async (req) => handleHook(ctx, req.params.event, (req.body ?? {}) as HookInput));
  app.get('/api/hooks/status', async () => hooksStatus(ctx.config));
  app.post('/api/hooks/install', async () => {
    try {
      return installHooks(ctx.config);
    } catch (err) {
      throw new RuleError('hooks_failed', (err as Error).message, 400);
    }
  });
  app.post('/api/hooks/uninstall', async () => {
    try {
      return uninstallHooks(ctx.config);
    } catch (err) {
      throw new RuleError('hooks_failed', (err as Error).message, 400);
    }
  });
  app.post('/api/claude-settings/cleanup-period', async (req) => {
    try {
      return setCleanupPeriodDays(ctx.config, Number((req.body as Body)?.days));
    } catch (err) {
      throw new RuleError('settings_failed', (err as Error).message, 400);
    }
  });

  // ---------- live updates (SSE) ----------

  app.get('/api/events', (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write(': conectado\n\n');
    const unsubscribe = ctx.bus.subscribe((msg) => res.write(`data: ${JSON.stringify(msg)}\n\n`));
    const ping = setInterval(() => res.write(': ping\n\n'), 20000);
    req.raw.on('close', () => {
      clearInterval(ping);
      unsubscribe();
    });
  });
}

/** The Antigravity CLI side as the runner decides it now (D100), when the runner is active here. */
function agyRuntime(ctx: AppContext): AgentLaneRuntime | undefined {
  if (!ctx.runner?.antigravityConcurrency) return undefined;
  return {
    concurrency: ctx.runner.antigravityConcurrency(),
    usage: ctx.runner.antigravityUsage?.() ?? null,
    window: ctx.runner.antigravityWindow?.() ?? null,
    fallback: ctx.runner.fallbackState?.() ?? null,
    limited: ctx.runner.limitedAgents?.() ?? [],
    openRouterUsage: ctx.runner.openRouterUsage?.() ?? null,
  };
}
