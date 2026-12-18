import { create } from 'zustand';
import { t } from '@/i18n';
import { useAuthStore } from '@/services/authStore';
import { useToastStore } from '@/services/toastStore';

/**
 * Writes Firestore has accepted locally but the server has not yet acknowledged.
 *
 * A modular-SDK write promise settles only on the server's acknowledgement, so awaiting
 * one with no connection never returns — Save spun forever while the entry already sat in
 * the local queue. Repository writes now hand such promises here instead (see
 * `settleOrQueue` in expenseRepository) and report the save as done.
 *
 * Warn on unload even on a trusted device. A configured persistent cache can
 * fall back to memory, and an auth change cannot settle the former user's writes.
 */
interface QueuedWritesState {
  pending: number;
}

export const useQueuedWritesStore = create<QueuedWritesState>(() => ({ pending: 0 }));

function blockUnloadWhileQueued(event: BeforeUnloadEvent): void {
  event.preventDefault();
  // Older browsers only show the prompt when returnValue is set.
  event.returnValue = '';
}

let unloadGuardBound = false;
let queueGeneration = 0;
const outstandingWrites = new Set<Promise<unknown>>();

useAuthStore.subscribe((state, previous) => {
  if (state.user?.uid !== previous.user?.uid) {
    queueGeneration++;
    useQueuedWritesStore.setState({ pending: 0 });
  }
});

function syncUnloadGuard(): void {
  if (typeof window === 'undefined') return;
  const wanted = outstandingWrites.size > 0;
  if (wanted && !unloadGuardBound) {
    window.addEventListener('beforeunload', blockUnloadWhileQueued);
    unloadGuardBound = true;
  } else if (!wanted && unloadGuardBound) {
    window.removeEventListener('beforeunload', blockUnloadWhileQueued);
    unloadGuardBound = false;
  }
}

function adjustPending(delta: number): void {
  const pending = Math.max(0, useQueuedWritesStore.getState().pending + delta);
  useQueuedWritesStore.setState({ pending });

}

/** Install the unload guard as soon as the SDK write is submitted. */
export function trackInFlightWrite(ack: Promise<unknown>): void {
  if (outstandingWrites.has(ack)) return;
  outstandingWrites.add(ack);
  syncUnloadGuard();
  const settle = () => {
    outstandingWrites.delete(ack);
    syncUnloadGuard();
  };
  void ack.then(settle, settle);
}

/**
 * Track a write that is queued locally until `ack` settles. A later rejection (rules
 * refusing it once the connection returns, for example) is shown to the user: the SDK
 * has already rolled the entry back out of the local view, so without a message it would
 * just vanish.
 */
export function trackQueuedWrite(ack: Promise<unknown>): void {
  const generation = queueGeneration;
  trackInFlightWrite(ack);
  adjustPending(1);
  ack.then(
    () => {
      if (generation === queueGeneration) adjustPending(-1);
    },
    (error: unknown) => {
      if (generation !== queueGeneration) return;
      adjustPending(-1);
      console.error('[queuedWrites] a queued write was rejected by the server', error);
      useToastStore.getState().show(t('queuedWriteRejected'));
    },
  );
}

/** True while at least one write is waiting for the server. */
export function hasQueuedWrites(): boolean {
  return outstandingWrites.size > 0;
}

/** Capture the app writes already submitted, including other auth generations. */
export async function waitForTrackedWrites(): Promise<void> {
  await Promise.allSettled(outstandingWrites);
}

function resetQueue(): void {
  queueGeneration++;
  useQueuedWritesStore.setState({ pending: 0 });
  outstandingWrites.clear();
  syncUnloadGuard();
}

export const resetQueuedWritesForTests = resetQueue;
