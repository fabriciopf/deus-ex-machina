import type { BranchStatus } from '../shared/domain';
import { ActionButton } from './ActionButton';
import { t } from './i18n';

/** The git-branch glyph in the color of the state (card #178), as Jira marks a ticket's development. */
export function BranchIcon({ status, size = 14 }: { status: BranchStatus; size?: number }) {
  const label = `${t(`card.branchState.${status.state}`, { base: status.base })} · ${t('card.branchCounts', { ahead: status.ahead, behind: status.behind, base: status.base })}`;
  return (
    <span className={`branch-icon b-${status.state}`} role="img" aria-label={label} title={label}>
      <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
        <circle cx="4" cy="3.5" r="1.8" />
        <circle cx="4" cy="12.5" r="1.8" />
        <circle cx="12" cy="4.5" r="1.8" />
        <path d="M4 5.3v5.4M12 6.3c0 3-4 2.8-7.6 4.6" />
      </svg>
    </span>
  );
}

/** The open card's branch: its state in words and the button that merges it into the base. */
export function BranchBox({ status, onMerge }: { status: BranchStatus; onMerge: () => Promise<unknown> }) {
  // A queued card shows the queue box instead of the button.
  const showButton = status.blocked !== 'queued' && status.blocked !== 'nothing';
  const merge = async () => {
    if (window.confirm(t('card.branchMergeConfirm', { branch: status.branch, base: status.base }))) await onMerge();
  };
  return (
    <div className={`branch-box b-${status.state}`}>
      <BranchIcon status={status} size={18} />
      <div className="branch-text">
        <strong>{t(`card.branchState.${status.state}`, { base: status.base })}</strong>
        <div className="small muted">
          <code>{status.branch}</code> · {t('card.branchCounts', { ahead: status.ahead, behind: status.behind, base: status.base })}
        </div>
        {showButton && status.blocked && <div className="small muted">{t(`card.branchBlocked.${status.blocked}`)}</div>}
      </div>
      {showButton && (
        <ActionButton className="btn" disabled={!!status.blocked} busyLabel={t('card.branchMerging')} onAction={merge}>
          {t('card.branchMerge', { base: status.base })}
        </ActionButton>
      )}
    </div>
  );
}
