import { describe, expect, it } from 'vitest';
import { buildUserPrompt, setupSection } from '../src/runner/prompt.js';
import { makeContext } from './helpers.js';

// Card #54: when a card goes from "Pronta para o agente" or "Não iniciada" to "Em andamento", the agent
// checks its project, labels, priority and due date before the work.
describe('card setup in the prompt', () => {
  function setup(fill = false) {
    const ctx = makeContext();
    const app = ctx.service.createApp({ name: 'financeiro' });
    ctx.service.createApp({ name: 'antigo' });
    const card = ctx.service.createCard({ title: 'Ajuste no relatório', descriptionMd: 'Entregar até sexta.' }, 'user', 'manual');
    const label = ctx.service.createLabel({ name: 'urgente' });
    if (fill) {
      ctx.service.updateCard(card.id, { appId: app.id, dueDate: '2026-12-18' }, 'user');
      ctx.service.setLabels(card.id, [label.id], 'user');
    }
    const input = () => ({
      config: ctx.config,
      detail: ctx.service.getCardDetail(card.id),
      apps: ctx.service.listApps(true),
      labels: ctx.service.listLabels(),
      cwd: 'C:/work',
      branch: null,
      commentsSince: null,
    });
    return { ctx, input };
  }

  it('asks for the check on the first run, with the projects, labels and today', () => {
    const { input } = setup();
    const prompt = buildUserPrompt('first', input(), null);
    expect(prompt).toContain('Antes de começar: confira a configuração do card');
    expect(prompt).toContain('hoje estão vazios: projeto, labels, prazo');
    expect(prompt).toContain('financeiro');
    expect(prompt).toContain('urgente');
    expect(prompt).toMatch(/hoje é \d{4}-\d{2}-\d{2}/);
    // The section comes before the card itself.
    expect(prompt.indexOf('confira a configuração')).toBeLessThan(prompt.indexOf('## Card #'));
  });

  it('formats today in local time', () => {
    const { input } = setup();
    expect(setupSection(input(), 'first', new Date(2026, 0, 5, 23, 30))).toContain('hoje é 2026-01-05');
  });

  it('on a requeue, only when something is still empty; never on other kinds', () => {
    const { input } = setup();
    expect(buildUserPrompt('requeue', input(), null)).toContain('confira a configuração do card');
    for (const kind of ['reply', 'adjust', 'comment', 'retry', 'midrun'] as const) {
      expect(setupSection(input(), kind)).toBe('');
    }
  });

  it('a requeued card with everything filled goes straight to the work; the first run still checks', () => {
    const { input } = setup(true);
    expect(buildUserPrompt('requeue', input(), null)).not.toContain('confira a configuração');
    const first = buildUserPrompt('first', input(), null);
    expect(first).toContain('confira a configuração');
    expect(first).not.toContain('hoje estão vazios');
  });
});
