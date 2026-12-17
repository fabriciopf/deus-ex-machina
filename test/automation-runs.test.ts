import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { AutomationEngine, AutomationService } from '../src/service/automations.js';
import { HIDE_DONE_RUNS_KEY, isRunDone, readHideDoneRuns, runCardState, runOutcome, visibleRuns } from '../src/ui/AutomationsView.js';
import { makeContext } from './helpers.js';

// Card #160, after review: a recurring automation stays on the list after it runs, and the screen shows
// the history of runs (when, which, why, how it ended, the card and where it is now).

const FAKE = path.resolve('test/fake-automation.mjs');
const schedule = { name: 'PRs parados', instruction: 'Liste os PRs parados.', trigger: { kind: 'schedule' as const, cron: '0 9 * * 1' } };
const watch = { name: 'E-mails do Omar', instruction: 'Resuma.', trigger: { kind: 'watch' as const, source: 'gmail', query: 'from:omar', everyMinutes: 15 } };

afterEach(() => {
  delete process.env.FAKE_AUTOMATION_RESULT;
});

describe('a recurring automation stays after it runs', () => {
  it('by hand, by the clock, and after its card is done and archived', async () => {
    const ctx = makeContext();
    const store = new AutomationService(ctx);
    const a = store.create({ draft: schedule });
    const manual = store.fire(a.id, 'manual').card!;
    ctx.service.moveCard(manual.id, { status: 'running' }, 'system');
    await new AutomationEngine(ctx, store).tick(new Date(new Date(a.nextRunAt!).getTime() + 60_000));
    ctx.service.moveCard(manual.id, { status: 'review' }, 'system');
    ctx.service.moveCard(manual.id, { status: 'done' }, 'user');
    ctx.service.setArchived(manual.id, true, 'user');
    const after = store.list();
    expect(after.map((x) => x.id)).toEqual([a.id]);
    expect(after[0].enabled).toBe(true);
    expect(after[0].fireCount).toBe(2);
    expect(after[0].nextRunAt).not.toBeNull();
  });

  it('the API keeps listing it after a run', async () => {
    const ctx = makeContext();
    const app = await buildApp(ctx, { serveUi: false });
    const a = (await app.inject({ method: 'POST', url: '/api/automations', payload: { request: 'x', draft: schedule } })).json().automation;
    await app.inject({ method: 'POST', url: `/api/automations/${a.id}/run`, payload: {} });
    const list = (await app.inject({ method: 'GET', url: '/api/automations' })).json();
    expect(list.automations.map((x: { id: number }) => x.id)).toEqual([a.id]);
    expect(list.runs).toHaveLength(1);
    await app.close();
  });
});

describe('history of runs', () => {
  it('records each card, skipped turn and failure, newest first, with the card state as it is now', () => {
    const ctx = makeContext();
    const store = new AutomationService(ctx);
    const a = store.create({ draft: schedule });
    const t0 = new Date(2026, 10, 23, 9, 0);
    const first = store.fire(a.id, 'schedule').card!;
    store.fire(a.id, 'schedule'); // skipped: the first card has not started
    store.recordRun(a, 'schedule', 'failed', { detail: 'banco travado', at: new Date(t0.getTime() + 3_600_000 * 24 * 365) });
    ctx.service.moveCard(first.id, { status: 'running' }, 'system');
    const runs = store.listRuns();
    expect(runs.map((r) => r.outcome)).toEqual(['failed', 'skipped', 'card']);
    expect(runs[2]).toMatchObject({ automationName: 'PRs parados', reason: 'schedule', cardId: first.id, cardStatus: 'running', cardArchived: false });
    expect(runs[1]).toMatchObject({ cardId: first.id, detail: `o card #${first.id} da vez anterior ainda está na fila` });
    expect(runs[0].detail).toBe('banco travado');
  });

  it('keeps the line after the automation is deleted or renamed', () => {
    const ctx = makeContext();
    const store = new AutomationService(ctx);
    const a = store.create({ draft: schedule });
    store.fire(a.id, 'manual');
    store.update(a.id, { draft: { ...schedule, name: 'Outro nome' } });
    store.delete(a.id);
    const [run] = store.listRuns();
    expect(run).toMatchObject({ automationId: null, automationName: 'PRs parados', outcome: 'card', reason: 'manual' });
  });

  it('a watch that keeps finding nothing updates one line instead of adding one per look', async () => {
    const ctx = makeContext({ claudeBin: process.execPath, claudeArgsPrefix: [FAKE] });
    const store = new AutomationService(ctx);
    const engine = new AutomationEngine(ctx, store);
    const a = store.create({ draft: watch });
    process.env.FAKE_AUTOMATION_RESULT = '{"items":[]}';
    await engine.check(a.id);
    await engine.check(a.id);
    await engine.check(a.id);
    let runs = store.listRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ outcome: 'nothing', repeatCount: 3, reason: 'watch' });
    process.env.FAKE_AUTOMATION_RESULT = '{"items":[{"id":"m1","title":"Pedido"}]}';
    await engine.check(a.id);
    process.env.FAKE_AUTOMATION_RESULT = '{"error":"sem acesso"}';
    await engine.check(a.id);
    process.env.FAKE_AUTOMATION_RESULT = '{"items":[]}';
    await engine.check(a.id);
    runs = store.listRuns();
    expect(runs.map((r) => r.outcome)).toEqual(['nothing', 'failed', 'card', 'nothing']);
    expect(runs[2].detail).toBe('Pedido');
    expect(runs[0].repeatCount).toBe(1);
  });

  it('says the outcome and the card state in Portuguese', () => {
    expect(runOutcome({ outcome: 'card', repeatCount: 1 })).toEqual({ label: 'Card criado', tone: 'ok' });
    expect(runOutcome({ outcome: 'skipped', repeatCount: 1 }).label).toBe('Pulada');
    expect(runOutcome({ outcome: 'failed', repeatCount: 1 }).tone).toBe('danger');
    expect(runOutcome({ outcome: 'nothing', repeatCount: 4 }).label).toBe('Nada novo (4 verificações)');
    expect(runCardState({ outcome: 'card', cardId: 7, cardStatus: 'review', cardArchived: false })).toBe('Em revisão');
    expect(runCardState({ outcome: 'card', cardId: 7, cardStatus: 'done', cardArchived: true })).toBe('arquivado');
    expect(runCardState({ outcome: 'card', cardId: null, cardStatus: null, cardArchived: false })).toBe('card apagado');
    expect(runCardState({ outcome: 'nothing', cardId: null, cardStatus: null, cardArchived: false })).toBe('');
  });
});

describe('hide done runs (card #474)', () => {
  const runs = [
    { id: 1, cardStatus: 'done' as const, cardArchived: false },
    { id: 2, cardStatus: 'review' as const, cardArchived: false },
    { id: 3, cardStatus: null, cardArchived: false },
    { id: 4, cardStatus: 'done' as const, cardArchived: true },
    { id: 5, cardStatus: 'backlog' as const, cardArchived: true },
    { id: 6, cardStatus: 'review' as const, cardArchived: true },
  ];

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('hides the runs whose card is done or archived, and shows all when off', () => {
    expect(visibleRuns(runs, true).map((r) => r.id)).toEqual([2, 3]);
    expect(visibleRuns(runs, false).map((r) => r.id)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(isRunDone({ cardStatus: 'review', cardArchived: false })).toBe(false);
    expect(isRunDone({ cardStatus: null, cardArchived: false })).toBe(false);
  });

  it('counts a card archived from any column as done (card #635)', () => {
    expect(isRunDone({ cardStatus: 'backlog', cardArchived: true })).toBe(true);
    expect(isRunDone({ cardStatus: 'review', cardArchived: true })).toBe(true);
    expect(isRunDone({ cardStatus: 'waiting_user', cardArchived: true })).toBe(true);
    expect(isRunDone({ cardStatus: 'done', cardArchived: true })).toBe(true);
    expect(isRunDone({ cardStatus: null, cardArchived: true })).toBe(false);
  });

  it('says archived in the all-hidden message in the three languages (card #635)', async () => {
    const { translate } = await import('../src/ui/i18n/index.js');
    expect(translate('pt-BR', 'automations.history.allDone')).toContain('concluído ou arquivado');
    expect(translate('en', 'automations.history.allDone')).toContain('done or archived');
    expect(translate('es', 'automations.history.allDone')).toContain('concluida o archivada');
  });

  it('comes on by default and only a stored off turns it off', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) });
    expect(readHideDoneRuns()).toBe(true);
    store.set(HIDE_DONE_RUNS_KEY, '0');
    expect(readHideDoneRuns()).toBe(false);
    store.set(HIDE_DONE_RUNS_KEY, '1');
    expect(readHideDoneRuns()).toBe(true);
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('blocked');
      },
    });
    expect(readHideDoneRuns()).toBe(true);
  });

  it('has the label and the all-hidden message in the three languages', async () => {
    const { automations } = await import('../src/ui/i18n/automations.js');
    expect(JSON.stringify(automations)).toContain('Esconder concluídas');
    expect(JSON.stringify(automations)).toContain('Hide done');
    expect(JSON.stringify(automations)).toContain('Ocultar concluidas');
  });
});

describe('editing in two fields (card #380)', () => {
  it('sends the instruction as written and the when only when it changed', async () => {
    const { editPayload } = await import('../src/ui/AutomationsView.js');
    const { triggerText } = await import('../src/ui/automation-labels.js');
    const when = triggerText(schedule.trigger);
    expect(editPayload(schedule, when, schedule.instruction)).toBeNull();
    expect(editPayload(schedule, when, 'Outra coisa.')).toEqual({ instruction: 'Outra coisa.', request: `${when}, Outra coisa.` });
    expect(editPayload(schedule, 'dias úteis às 18h', schedule.instruction)).toEqual({
      instruction: schedule.instruction,
      when: 'dias úteis às 18h',
      request: `dias úteis às 18h, ${schedule.instruction}`,
    });
  });
});
