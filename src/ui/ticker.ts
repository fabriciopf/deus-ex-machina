import { useEffect, useState } from 'react';

/** How often a ticker moves to the next line (the usage pill, D83, and the Slack/e-mail notice, D146). */
export const TICK_MS = 5000;

function reducedMotion(): boolean {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

export interface Ticker {
  /** Index in the track (0..n); n is the copy of the first line at the end. */
  step: number;
  /** The move to `step` is animated. */
  animate: boolean;
  /** Hovering holds the current line. */
  hold: (held: boolean) => void;
  /** Call on the track's transitionend: the copy of the first line snaps back to the top. */
  onTransitionEnd: () => void;
}

/**
 * Vertical ticker over `n` lines, one every 5 s, always scrolling up (D83). The track renders the lines
 * plus a copy of the first one: the last step lands on that copy and snaps back to the top when the
 * scroll ends. `signature` changes when the set of lines changes, and the ticker starts over.
 */
export function useTicker(n: number, signature: string, ms = TICK_MS): Ticker {
  const [tick, setTick] = useState({ step: 0, animate: false });
  const [held, setHeld] = useState(false);
  useEffect(() => setTick({ step: 0, animate: false }), [signature]);
  useEffect(() => {
    if (n < 2 || held) return;
    const t = window.setInterval(() => {
      if (reducedMotion()) setTick((s) => ({ step: (s.step + 1) % n, animate: false }));
      // A hidden tab may skip the transitionend that snaps back: start over from the top.
      else setTick((s) => (s.step >= n ? { step: 0, animate: false } : { step: s.step + 1, animate: true }));
    }, ms);
    return () => window.clearInterval(t);
  }, [n, held, ms]);
  return {
    step: Math.min(tick.step, n > 1 ? n : 0),
    animate: tick.animate,
    hold: setHeld,
    onTransitionEnd: () => {
      if (tick.step >= n) setTick({ step: 0, animate: false });
    },
  };
}

/** The lines plus the copy of the first one that a ticker with more than one line needs. */
export function tickerTrack<T>(rows: T[]): T[] {
  return rows.length > 1 ? [...rows, rows[0]] : rows;
}
