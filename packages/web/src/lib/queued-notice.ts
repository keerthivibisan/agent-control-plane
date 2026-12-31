import { useSyncExternalStore } from 'react';
import type { QueuedAnswer } from './api';

/**
 * ADR-0048: an owner action that answered `202` was kept, not carried out. The page the action
 * came from cannot show that in its own result, so the action hooks post one notice here and the
 * app shell shows it until the owner dismisses it.
 */
export interface QueuedNotice {
  /** Bumps on every post, so a second queued action shows again after a dismiss. */
  id: number;
  answer: QueuedAnswer;
}

let current: QueuedNotice | null = null;
let counter = 0;
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

export function announceQueued(answer: QueuedAnswer): void {
  counter += 1;
  current = { id: counter, answer };
  emit();
}

export function dismissQueued(): void {
  if (current === null) return;
  current = null;
  emit();
}

export function useQueuedNotice(): QueuedNotice | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
    () => null,
  );
}
