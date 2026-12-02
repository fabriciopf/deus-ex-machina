import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { MailItem, MailState } from '../shared/mail';
import { newestAt, pendingSlack, type SlackItem, type SlackState } from '../shared/slack';
import { ChatIcon, MailIcon } from './HeaderIcons';
import { locale, t, type MessageKey } from './i18n';
import { tickerTrack, useTicker } from './ticker';

/** Newest message time the viewer dismissed, per source; the notice comes back when a newer one arrives. */
export const SLACK_DISMISS_KEY = 'cb:slack-dismissed';
export const MAIL_DISMISS_KEY = 'cb:mail-dismissed';
/** Lines per panel; the rest becomes "+N", so the dock does not eat the board. */
const SHOWN = 3;

function readStored(key: string): number {
  try {
    return Number(localStorage.getItem(key)) || 0;
  } catch {
    return 0;
  }
}

/** Items newer than what the viewer dismissed, and the dismiss action. */
function useDismissable<T extends { at: string }>(key: string, items: T[]): { items: T[]; dismiss: () => void } {
  const [dismissedAt, setDismissedAt] = useState(() => readStored(key));
  const pending = pendingSlack(items, dismissedAt);
  const dismiss = () => {
    const at = newestAt(pending);
    try {
      localStorage.setItem(key, String(at));
    } catch {
      /* storage unavailable: dismissed only in this tab */
    }
    setDismissedAt(at);
  };
  return { items: pending, dismiss };
}

export interface InboxPending {
  slack: SlackItem[];
  mail: MailItem[];
  dismissSlack: () => void;
  dismissMail: () => void;
}

/** What the notice shows now, per source: read through the connector, newer than what was dismissed. */
export function useInboxPending(slack: SlackState | null | undefined, mail: MailState | null | undefined): InboxPending {
  const s = useDismissable(SLACK_DISMISS_KEY, slack?.available ? slack.items : []);
  const m = useDismissable(MAIL_DISMISS_KEY, mail?.available ? mail.items : []);
  return { slack: s.items, mail: m.items, dismissSlack: s.dismiss, dismissMail: m.dismiss };
}

/** "16:28" today, "ter. 16:28" on another day. */
function when(iso: string, now: number): string {
  const d = new Date(iso);
  const sameDay = d.toDateString() === new Date(now).toDateString();
  return d.toLocaleString(locale(), sameDay ? { hour: '2-digit', minute: '2-digit' } : { weekday: 'short', hour: '2-digit', minute: '2-digit' });
}

const hhmm = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' }) : '');

interface Panel {
  key: 'slack' | 'mail';
  node: ReactNode;
}

function PanelHead({ icon, title, hint, href, open, onDismiss }: { icon: ReactNode; title: string; hint: string; href: string; open: string; onDismiss: () => void }) {
  return (
    <div className="inbox-head" title={hint}>
      <strong className="inbox-count">
        {icon} {title}
      </strong>
      <a className="btn small primary" href={href} target="_blank" rel="noreferrer">
        {open}
      </a>
      <button type="button" className="btn small" onClick={onDismiss}>
        {t('app.inbox.dismiss')}
      </button>
    </div>
  );
}

const moreLine = (rest: number, one: MessageKey, many: MessageKey) =>
  rest > 0 && <li className="inbox-meta">{rest === 1 ? t(one) : t(many, { count: rest })}</li>;

function slackPanel(items: SlackItem[], checkedAt: string | null, onDismiss: () => void, now: number): Panel {
  return {
    key: 'slack',
    node: (
      <>
        <PanelHead
          icon={<ChatIcon />}
          title={items.length === 1 ? t('app.slack.one') : t('app.slack.many', { count: items.length })}
          hint={t('app.slack.hint', { checked: hhmm(checkedAt) })}
          href="https://app.slack.com/client"
          open={t('app.slack.open')}
          onDismiss={onDismiss}
        />
        <ul className="inbox-items">
          {items.slice(0, SHOWN).map((i) => (
            <li key={`${i.at}|${i.from}`} data-kind={i.kind}>
              <strong>{i.from}</strong>
              <span className="inbox-meta">
                {' '}
                · <span className={'inbox-where ' + i.kind}>{i.where}</span> · {when(i.at, now)}
              </span>
              {i.topic && <span> · {i.topic}</span>}
            </li>
          ))}
          {moreLine(items.length - SHOWN, 'app.slack.moreOne', 'app.slack.more')}
        </ul>
      </>
    ),
  };
}

function mailPanel(items: MailItem[], mail: MailState, onDismiss: () => void, now: number): Panel {
  // The count is of the inbox (up to one page), not only of what is newer than the dismissal.
  const total = Math.max(mail.total, items.length);
  const title = mail.more ? t('app.mail.manyMore', { count: total }) : total === 1 ? t('app.mail.one') : t('app.mail.many', { count: total });
  return {
    key: 'mail',
    node: (
      <>
        <PanelHead
          icon={<MailIcon />}
          title={title}
          hint={t('app.mail.hint', { checked: hhmm(mail.checkedAt) })}
          href="https://mail.google.com/mail/u/0/#inbox"
          open={t('app.mail.open')}
          onDismiss={onDismiss}
        />
        <ul className="inbox-items">
          {items.slice(0, SHOWN).map((i) => (
            <li key={`${i.at}|${i.from}|${i.subject}`}>
              <a href={i.link} target="_blank" rel="noreferrer">
                <strong>{i.from}</strong>
                <span className="inbox-meta"> · {when(i.at, now)}</span> · {i.subject}
              </a>
            </li>
          ))}
          {moreLine(total - Math.min(SHOWN, items.length), 'app.mail.moreOne', 'app.mail.more')}
        </ul>
      </>
    ),
  };
}

/**
 * Notice in the strip at the foot (D146): the Slack conversations waiting for the user and the unread
 * e-mails. With both, the two panels alternate every 5 s scrolling up, the same ticker as the usage
 * pill in the header (D83); hovering holds the panel. Every panel takes the height of the tallest one,
 * so the dock does not jump when the panel changes.
 */
export function InboxBanner({ pending, slack, mail }: { pending: InboxPending; slack: SlackState | null | undefined; mail: MailState | null | undefined }) {
  const now = Date.now();
  const panels: Panel[] = [];
  if (pending.slack.length > 0) panels.push(slackPanel(pending.slack, slack?.checkedAt ?? null, pending.dismissSlack, now));
  if (pending.mail.length > 0 && mail) panels.push(mailPanel(pending.mail, mail, pending.dismissMail, now));
  const n = panels.length;
  const tick = useTicker(n, panels.map((p) => p.key).join('|'));
  const track = tickerTrack(panels);
  const first = useRef<HTMLDivElement>(null);
  const [rowH, setRowH] = useState(0);
  useLayoutEffect(() => {
    const el = first.current;
    if (!el) return;
    const sync = () => setRowH(el.offsetHeight);
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    return () => observer.disconnect();
  }, [n]);

  return (
    <div className="banner info inbox-banner" onMouseEnter={() => tick.hold(true)} onMouseLeave={() => tick.hold(false)}>
      <div className="inbox-viewport" style={n > 1 && rowH ? { height: rowH } : undefined}>
        <div
          className={'inbox-track' + (tick.animate ? ' animate' : '')}
          style={n > 1 ? { transform: `translateY(-${tick.step * rowH}px)` } : undefined}
          onTransitionEnd={tick.onTransitionEnd}
        >
          {track.map((p, i) => (
            <div key={p.key + '-' + i} ref={i === 0 ? first : undefined} className={'inbox-panel inbox-' + p.key} aria-hidden={n > 1 && i === n ? true : undefined}>
              {p.node}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
