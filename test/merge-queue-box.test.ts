import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { MergeQueueInfo } from '../src/shared/domain';
import { MergeQueueBox } from '../src/ui/MergeQueueBox';

// Card #122: the card shows its position in the merge queue and the step in progress.

const info = (extra: Partial<MergeQueueInfo> = {}): MergeQueueInfo => ({
  state: 'running',
  position: 1,
  total: 2,
  step: 'ci',
  detail: 'Esperando o CI: 2 de 3 checks passaram',
  prUrl: 'https://github.com/acme/app/pull/7',
  attempt: 1,
  cancelRequested: false,
  since: '2026-12-15T10:00:00Z',
  ...extra,
});

const render = (i: MergeQueueInfo) => renderToStaticMarkup(createElement(MergeQueueBox, { info: i, onCancel: async () => undefined }));

describe('MergeQueueBox', () => {
  it('shows the position, the steps with the current one marked, what it is doing and the PR', () => {
    const html = render(info());
    expect(html).toMatch(/Posição 1 de 2/);
    // The steps before the current one are ticked; the current one is flagged.
    expect(html).toMatch(/<li class="done">✓ Atualizar com a base<\/li>/);
    expect(html).toMatch(/<li class="done">✓ Push e PR<\/li>/);
    expect(html).toMatch(/<li class="current" aria-current="step">CI<\/li>/);
    expect(html).toMatch(/<li class="">Merge<\/li>/);
    expect(html).toMatch(/Esperando o CI: 2 de 3 checks passaram/);
    expect(html).toMatch(/href="https:\/\/github\.com\/acme\/app\/pull\/7"/);
    expect(html).toMatch(/Cancelar a fila/);
  });

  it('a card that waits shows its place, no steps yet', () => {
    const html = render(info({ state: 'queued', position: 2, step: null, detail: null, prUrl: null }));
    expect(html).toMatch(/Posição 2 de 2/);
    expect(html).toMatch(/Esperando os cards à frente/);
    expect(html).not.toMatch(/merge-steps/);
  });

  it('says so when the base moved and the card was updated again, and when a cancel is pending', () => {
    expect(render(info({ attempt: 2 }))).toMatch(/Passada 2: a base andou/);
    const cancelling = render(info({ cancelRequested: true }));
    expect(cancelling).toMatch(/Cancelando ao fim da etapa atual/);
    expect(cancelling).not.toMatch(/Cancelar a fila/);
  });
});
