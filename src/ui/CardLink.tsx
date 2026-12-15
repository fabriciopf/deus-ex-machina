import type { AnchorHTMLAttributes } from 'react';
import { cardHref, opensElsewhere } from './card-url';

type Props = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> & {
  cardId: number;
  onOpen: (id: number) => void;
};

/**
 * A link to a card (card #576, D148): a plain click opens it in this tab's modal; Ctrl/Cmd-click, the
 * middle button and the browser's "open in new tab" follow the `?card=N` address to another tab.
 */
export function CardLink({ cardId, onOpen, onClick, children, ...rest }: Props) {
  return (
    <a
      {...rest}
      href={cardHref(cardId)}
      onClick={(e) => {
        onClick?.(e);
        if (e.defaultPrevented || opensElsewhere(e)) return;
        e.preventDefault();
        onOpen(cardId);
      }}
    >
      {children}
    </a>
  );
}
