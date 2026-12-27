import { MERGE_STEPS, type MergeQueueInfo } from '../shared/domain';
import { ActionButton } from './ActionButton';
import { t } from './i18n';

/**
 * Where an approved card is on its way to the base branch (card #122): its position among the cards
 * queued for the same repository, the steps and the one in progress, what that step is doing and
 * the PR. The card stays in "Em revisão" until the merge is done.
 */
export function MergeQueueBox({ info, onCancel }: { info: MergeQueueInfo; onCancel: () => Promise<unknown> }) {
  const current = info.step ? MERGE_STEPS.indexOf(info.step) : -1;
  return (
    <div className="merge-box" role="status">
      <div className="section-title">
        {info.state === 'running' && <span className="spinner" />} {t('card.merge.title')}
      </div>
      <div className="small">{t(info.manual ? 'card.merge.manualIntro' : 'card.merge.intro')}</div>
      <div className="small">
        {t('card.merge.position', { position: info.position, total: info.total })}
        {info.state === 'queued' ? ` · ${t('card.merge.waiting')}` : ''}
      </div>
      {info.state === 'running' && (
        <ol className="merge-steps" aria-label={t('card.merge.title')}>
          {MERGE_STEPS.map((step, i) => (
            <li key={step} className={i < current ? 'done' : i === current ? 'current' : ''} aria-current={i === current ? 'step' : undefined}>
              {i < current ? '✓ ' : ''}
              {t(`card.merge.step.${step}`)}
            </li>
          ))}
        </ol>
      )}
      {info.cancelRequested ? <div className="small muted">{t('card.merge.cancelRequested')}</div> : info.detail && <div className="small muted">{info.detail}</div>}
      {info.attempt > 1 && <div className="small muted">{t('card.merge.attempt', { attempt: info.attempt })}</div>}
      {info.prUrl && (
        <div className="small">
          PR: <a href={info.prUrl} target="_blank" rel="noreferrer">{info.prUrl}</a>
        </div>
      )}
      {!info.cancelRequested && (
        <div className="actions">
          <ActionButton className="btn" busyLabel={t('card.merge.cancelling')} onAction={onCancel}>
            {t('card.merge.cancel')}
          </ActionButton>
        </div>
      )}
    </div>
  );
}
