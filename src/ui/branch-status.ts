// Status of each card's branch (card #178), as the last board load brought it: the tiles read it
// from here, so it does not have to travel through every list between the app and the cover.
import { useSyncExternalStore } from 'react';
import type { BranchStatus } from '../shared/domain';

const listeners = new Set<() => void>();
let branches: Record<number, BranchStatus> = {};

export function setBranches(next: Record<number, BranchStatus> | undefined): void {
  const value = next ?? {};
  if (JSON.stringify(value) === JSON.stringify(branches)) return;
  branches = value;
  for (const l of listeners) l();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export function useBranchStatus(cardId: number): BranchStatus | undefined {
  const get = () => branches[cardId];
  return useSyncExternalStore(subscribe, get, get);
}
