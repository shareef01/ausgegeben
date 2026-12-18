import { create } from 'zustand';
import { hasQueuedWrites, useQueuedWritesStore } from '@/services/queuedWrites';

/**
 * Keeps a running tab working across a PWA update without dropping unsynced writes.
 *
 * A waiting service worker can take control of every open tab once a user accepts
 * the update in any tab. Each tab checks its own writes and critical operations
 * before reloading. See web/qa/pwa-update-repro.mjs for the cross-tab check.
 *
 * With the default memory-only Firestore cache, writes made offline live in this
 * tab until the server acknowledges them. While a tab defers its reload, it
 * keeps using the old code. Preloading lazy screens when the shell is idle lets
 * it use them after the worker updates its precache. Chunk-load failures also
 * use the guarded reload.
 */

interface StaleBuildState {
  /** A chunk of the running build could not be loaded; a reload is scheduled. */
  stale: boolean;
  /** The reload is being held back until queued writes and critical operations finish. */
  waitingForWrites: boolean;
}

export const useStaleBuildStore = create<StaleBuildState>(() => ({ stale: false, waitingForWrites: false }));

const CHUNK_ERROR_PATTERNS = [
  /failed to fetch dynamically imported module/i, // Chromium
  /error loading dynamically imported module/i, // Firefox
  /importing a module script failed/i, // Safari
  /unable to preload css/i, // Vite's CSS preload helper
  /'text\/html' is not a valid javascript mime type/i,
];

/** True for the errors a browser raises when a lazily imported chunk cannot be fetched. */
export function isChunkLoadError(error: unknown): boolean {
  if (!error) return false;
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (error instanceof Error && error.name === 'ChunkLoadError') return true;
  return CHUNK_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}

let reloadImpl: () => void = () => window.location.reload();
let unsubscribeWrites: (() => void) | null = null;
let criticalOperations = 0;
const criticalOperationWaiters = new Set<() => void>();

/**
 * Mark an in-flight critical operation (restore, rollback, account deletion, sign-out,
 * or an unsaved form draft) so a pending stale-build reload waits until it finishes.
 * Returns an idempotent release function.
 */
export function beginCriticalOperation(): () => void {
  criticalOperations += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    criticalOperations = Math.max(0, criticalOperations - 1);
    if (!criticalOperations) {
      for (const resolve of criticalOperationWaiters) resolve();
      criticalOperationWaiters.clear();
    }
    maybeCompleteDeferredReload();
  };
}

export function hasCriticalOperations(): boolean {
  return criticalOperations > 0;
}

export function waitForCriticalOperations(): Promise<void> {
  if (!hasCriticalOperations()) return Promise.resolve();
  return new Promise(resolve => criticalOperationWaiters.add(resolve));
}

function canReloadNow(): boolean {
  return !hasQueuedWrites() && criticalOperations === 0;
}

function maybeCompleteDeferredReload(): void {
  const { stale, waitingForWrites } = useStaleBuildStore.getState();
  if (!stale || !waitingForWrites) return;
  if (!canReloadNow()) return;
  unsubscribeWrites?.();
  unsubscribeWrites = null;
  useStaleBuildStore.setState({ waitingForWrites: false });
  reloadImpl();
}

/**
 * Reload into the deployed build as soon as doing so cannot lose data: immediately when
 * nothing is queued and no critical operation is running, otherwise once both drain.
 * Idempotent.
 */
export function requestReloadWhenSafe(): void {
  if (useStaleBuildStore.getState().stale) return;
  if (canReloadNow()) {
    useStaleBuildStore.setState({ stale: true, waitingForWrites: false });
    reloadImpl();
    return;
  }
  useStaleBuildStore.setState({ stale: true, waitingForWrites: true });
  unsubscribeWrites = useQueuedWritesStore.subscribe(() => {
    maybeCompleteDeferredReload();
  });
}

/**
 * Wrap a lazy-import factory so a missing chunk schedules a safe reload instead of
 * crashing the whole app into the error boundary. `fallback` renders in the screen's
 * place meanwhile, leaving the rest of the shell (and the Firestore instance holding the
 * write queue) alive.
 */
export function guardChunkImport<T>(load: () => Promise<T>, fallback: () => T): () => Promise<T> {
  return () =>
    load().catch((error: unknown) => {
      if (!isChunkLoadError(error)) throw error;
      requestReloadWhenSafe();
      return fallback();
    });
}

/**
 * Fetch and evaluate the given lazy chunks while this build's precache is still intact.
 * Once evaluated, a dynamic import resolves from the module map with no network or cache
 * access, so a later service-worker swap cannot strand the screen. A chunk that is
 * already missing means this tab started on an outdated build: reload when safe.
 */
export async function preloadChunks(loaders: ReadonlyArray<() => Promise<unknown>>): Promise<void> {
  const results = await Promise.allSettled(loaders.map((load) => load()));
  if (results.some((result) => result.status === 'rejected' && isChunkLoadError(result.reason))) {
    requestReloadWhenSafe();
  }
}

/** Vite fires this on window when its own preload helper fails to fetch a dependency. */
export function installPreloadErrorHandler(target: Pick<Window, 'addEventListener'> = window): void {
  target.addEventListener('vite:preloadError', () => requestReloadWhenSafe());
}

export function setReloadForTests(fn: () => void): void {
  reloadImpl = fn;
}

export function resetStaleBuildForTests(): void {
  unsubscribeWrites?.();
  unsubscribeWrites = null;
  criticalOperations = 0;
  useStaleBuildStore.setState({ stale: false, waitingForWrites: false });
  reloadImpl = () => window.location.reload();
}
