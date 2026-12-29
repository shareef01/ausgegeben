import { clearExpenseSubmissionJournal } from '@/services/expenseSubmissionJournal';
import { clearAllTimeHistory } from '@/services/allTimeHistoryStore';
import {
  clearLocalFirestoreCache,
  FirestoreStorageRetainedError,
  clearResidualAuthStorage,
  getStorageGrantIdForCleanup,
  resetPersistentStorageEnabled,
  setPersistentAuthEnabled,
} from '@/services/firebase';
import { clearBackupReminder } from '@/services/backupReminder';
import { clearStoredOnboarding } from '@/services/preferencesStore';
import { clearStoredDraft } from '@/utils/draftStorage';
import { useAuthStore } from '@/services/authStore';

/**
 * Account cleanup after sign-out or account deletion.
 *
 * The old flow chained independent local wipes with `await`: a failure clearing one
 * store (most often the Firestore IndexedDB cache) skipped every later step, even though
 * the cloud data and Auth identity were already gone. This module runs every step,
 * collects the outcomes, and leaves a durable marker when anything failed so the next
 * launch can retry the remaining local cleanup without an authentication token.
 *
 * The per-tab draft is cleared before awaited storage operations. No step depends on
 * a previous one having succeeded.
 */

export type LocalCleanupMode = 'sign-out' | 'delete-account';

export type LocalCleanupStepId =
  | 'transaction-draft'
  | 'firestore-cache'
  | 'all-time-history'
  | 'submission-journal'
  | 'onboarding-flag'
  | 'backup-reminder'
  | 'auth-storage'
  | 'auth-persistence'
  | 'storage-preference';

export interface LocalCleanupStepResult {
  id: LocalCleanupStepId;
  ok: boolean;
  error?: unknown;
}

export interface LocalCleanupResult {
  /** True only when every applicable step reported success. */
  complete: boolean;
  /** True when a durable pending marker was stored, so the next launch can retry. */
  retryable: boolean;
  /** True when the pending marker write itself succeeded. */
  pendingRecorded: boolean;
  steps: LocalCleanupStepResult[];
}

export interface LocalCleanupOptions {
  uid: string;
  mode: LocalCleanupMode;
  /** Bound on the submission-journal wipe (default 10 s). */
  journalTimeoutMs?: number;
  /** Bound on the Firestore-cache wipe (default 20 s). */
  cacheTimeoutMs?: number;
}

export interface PendingLocalCleanup {
  uid: string;
  mode: LocalCleanupMode;
  requestedAt: number;
  requestId?: string;
  storageGrantId?: string | null;
}

/**
 * Everything the cleanup needs, injectable so each failure mode can be tested without a
 * browser or real IndexedDB. The defaults are the production implementations.
 */
export interface LocalCleanupDeps {
  clearTransactionDraft: (uid: string) => boolean;
  clearAllTimeHistory: (uid: string) => Promise<boolean>;
  clearSubmissionJournal: (uid: string) => Promise<boolean>;
  clearOnboardingFlag: (uid: string) => boolean;
  clearBackupReminder: (uid: string) => boolean;
  clearResidualAuthStorage: (uid?: string) => boolean;
  disableAuthPersistence: () => boolean;
  disableStoragePreference: (uid: string, grantId?: string | null) => boolean;
  clearFirestoreCache: () => Promise<void>;
  readPending: (key: string) => PendingLocalCleanup | null;
  writePending: (pending: PendingLocalCleanup, key: string) => boolean;
  removePending: (key: string) => boolean;
  now: () => number;
}

/** Thrown by the session-ending services when any local step failed. */
export class LocalCleanupError extends Error {
  constructor(readonly result: LocalCleanupResult) {
    super('local_cleanup_failed');
    this.name = 'LocalCleanupError';
  }
}

export const LOCAL_CLEANUP_PENDING_KEY = 'ausgegeben-local-cleanup-pending-v1';
export const LOCAL_CLEANUP_PENDING_PREFIX = 'ausgegeben-local-cleanup-pending-v2:';
const LOCAL_CLEANUP_CHANGED_EVENT = 'ausgegeben:local-cleanup-changed';

const DEFAULT_JOURNAL_TIMEOUT_MS = 10_000;
const DEFAULT_CACHE_TIMEOUT_MS = 20_000;

/**
 * Separate keys let peer tabs write cleanup requests for different accounts independently.
 * The record holds only account and grant identifiers plus cleanup metadata.
 */
function pendingKey(uid: string, mode: LocalCleanupMode): string {
  return `${LOCAL_CLEANUP_PENDING_PREFIX}${mode}:${encodeURIComponent(uid)}`;
}

function pendingKeys(): string[] {
  try {
    return Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i))
      .filter((key): key is string => key !== null && isPendingKey(key));
  } catch {
    return [];
  }
}

function isPendingKey(key: string): boolean {
  return key === LOCAL_CLEANUP_PENDING_KEY || key.startsWith(LOCAL_CLEANUP_PENDING_PREFIX);
}

function readPendingFromStorage(key: string): PendingLocalCleanup | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingLocalCleanup>;
    if (typeof parsed.uid !== 'string' || parsed.uid.length === 0) return null;
    if (parsed.mode !== 'sign-out' && parsed.mode !== 'delete-account') return null;
    if (key !== LOCAL_CLEANUP_PENDING_KEY && key !== pendingKey(parsed.uid, parsed.mode)) return null;
    return {
      uid: parsed.uid,
      mode: parsed.mode,
      requestedAt: typeof parsed.requestedAt === 'number' ? parsed.requestedAt : 0,
      requestId: typeof parsed.requestId === 'string' ? parsed.requestId : undefined,
      storageGrantId: typeof parsed.storageGrantId === 'string' || parsed.storageGrantId === null
        ? parsed.storageGrantId
        : undefined,
    };
  } catch {
    return null;
  }
}

function notifyPendingChanged(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(LOCAL_CLEANUP_CHANGED_EVENT));
}

function writePendingToStorage(pending: PendingLocalCleanup, key: string): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(pending));
    notifyPendingChanged();
    return true;
  } catch {
    return false;
  }
}

function removePendingFromStorage(key: string): boolean {
  try {
    localStorage.removeItem(key);
    notifyPendingChanged();
    return true;
  } catch {
    return false;
  }
}

const defaultDeps: LocalCleanupDeps = {
  // Arrow wrappers, not direct references: the exported bindings stay live, so tests and
  // future instrumentation can observe/replace a step without rebuilding this object.
  clearTransactionDraft: (uid) => clearStoredDraft(uid),
  clearAllTimeHistory: (uid) => clearAllTimeHistory(uid),
  clearSubmissionJournal: (uid) => clearExpenseSubmissionJournal(uid),
  clearOnboardingFlag: (uid) => clearStoredOnboarding(uid),
  clearBackupReminder: (uid) => clearBackupReminder(uid),
  clearResidualAuthStorage: (uid) => clearResidualAuthStorage(uid || null),
  // Returning false here means storage itself refused the write; that is not proof the
  // flag is gone, so cleanup reports it as a failed step instead of assuming success.
  disableAuthPersistence: () => setPersistentAuthEnabled(false),
  disableStoragePreference: (uid, grantId) => resetPersistentStorageEnabled(uid, grantId),
  clearFirestoreCache: () => clearLocalFirestoreCache(),
  readPending: readPendingFromStorage,
  writePending: writePendingToStorage,
  removePending: removePendingFromStorage,
  now: () => Date.now(),
};

const STEPS_BY_MODE: Record<LocalCleanupMode, readonly LocalCleanupStepId[]> = {
  'sign-out': [
    'transaction-draft',
    'firestore-cache',
    'all-time-history',
    'auth-storage',
    'auth-persistence',
    'storage-preference',
  ],
  'delete-account': [
    'transaction-draft',
    'firestore-cache',
    'all-time-history',
    'submission-journal',
    'onboarding-flag',
    'backup-reminder',
    'auth-storage',
    'auth-persistence',
    'storage-preference',
  ],
};

/**
 * Reject after `ms` without leaving the original promise's eventual rejection unhandled.
 * Used so a blocked IndexedDB connection cannot hang sign-out or account deletion forever.
 */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  if (!Number.isFinite(ms) || ms <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label}_timeout`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function runStep(
  id: LocalCleanupStepId,
  options: LocalCleanupOptions,
  deps: LocalCleanupDeps,
  storageGrantId: string | null | undefined,
  resuming: boolean,
): Promise<void> {
  switch (id) {
    case 'transaction-draft':
      if (!deps.clearTransactionDraft(options.uid)) throw new Error('transaction_draft_not_cleared');
      return;
    case 'firestore-cache':
      await withTimeout(
        deps.clearFirestoreCache(),
        options.cacheTimeoutMs ?? DEFAULT_CACHE_TIMEOUT_MS,
        id,
      );
      return;
    case 'all-time-history': {
      const grantId = resuming ? getStorageGrantIdForCleanup(options.uid) : null;
      if (grantId && grantId !== storageGrantId) return;
      const cleared = await withTimeout(
        deps.clearAllTimeHistory(options.uid),
        options.journalTimeoutMs ?? DEFAULT_JOURNAL_TIMEOUT_MS,
        id,
      );
      if (!cleared) throw new Error('all_time_history_not_cleared');
      return;
    }
    case 'submission-journal': {
      const cleared = await withTimeout(
        deps.clearSubmissionJournal(options.uid),
        options.journalTimeoutMs ?? DEFAULT_JOURNAL_TIMEOUT_MS,
        id,
      );
      if (!cleared) throw new Error('submission_journal_not_cleared');
      return;
    }
    case 'onboarding-flag':
      if (!deps.clearOnboardingFlag(options.uid)) throw new Error('onboarding_flag_not_cleared');
      return;
    case 'backup-reminder':
      if (!deps.clearBackupReminder(options.uid)) throw new Error('backup_reminder_not_cleared');
      return;
    case 'auth-storage':
      if (!deps.clearResidualAuthStorage(options.uid)) throw new Error('auth_storage_not_cleared');
      return;
    case 'auth-persistence': {
      const current = useAuthStore.getState().user;
      if (resuming || (current && current.uid !== options.uid)) return;
      if (!deps.disableAuthPersistence()) throw new Error('auth_persistence_not_reset');
      return;
    }
    case 'storage-preference':
      if (resuming && storageGrantId === undefined) return;
      if (!deps.disableStoragePreference(options.uid, storageGrantId)) throw new Error('storage_preference_not_reset');
      return;
  }
}

/**
 * Run every applicable local cleanup step, even if one fails.
 *
 * Persist the request before cleanup. Keep it while there are retryable failures, so
 * a partial wipe is retried on the next launch (see [retryPendingLocalCleanup]). The
 * returned `complete` flag is the only thing callers may present as a successful local
 * deletion; `retryable` says whether that retry was actually persisted.
 */
export async function runLocalCleanup(
  options: LocalCleanupOptions,
  deps: LocalCleanupDeps = defaultDeps,
): Promise<LocalCleanupResult> {
  const pending: PendingLocalCleanup = {
    uid: options.uid,
    mode: options.mode,
    requestedAt: deps.now(),
    requestId: globalThis.crypto?.randomUUID?.(),
    storageGrantId: getStorageGrantIdForCleanup(options.uid),
  };
  const key = pendingKey(options.uid, options.mode);
  const recorded = options.uid !== '' && deps.writePending(pending, key);
  return executeCleanup(options, deps, key, pending, recorded, false);
}

function matchesPending(stored: PendingLocalCleanup | null, expected: PendingLocalCleanup): boolean {
  return stored?.uid === expected.uid && stored.mode === expected.mode
    && stored.requestedAt === expected.requestedAt && stored.requestId === expected.requestId;
}

async function executeCleanup(
  options: LocalCleanupOptions,
  deps: LocalCleanupDeps,
  key: string,
  pending: PendingLocalCleanup,
  pendingRecorded: boolean,
  resuming: boolean,
): Promise<LocalCleanupResult> {
  const steps: LocalCleanupStepResult[] = [];
  for (const id of STEPS_BY_MODE[options.mode]) {
    try {
      if (resuming && (useAuthStore.getState().user || !matchesPending(deps.readPending(key), pending))) {
        return { complete: false, retryable: true, pendingRecorded, steps };
      }
      await runStep(id, options, deps, pending.storageGrantId, resuming);
      steps.push({ id, ok: true });
    } catch (error) {
      steps.push({ id, ok: false, error });
    }
  }

  const complete = steps.every((step) => step.ok);
  const retryableFailure = steps.some(step => !step.ok && !(step.error instanceof FirestoreStorageRetainedError));
  let retryable = false;
  if (pendingRecorded) {
    try {
      if (matchesPending(deps.readPending(key), pending)) {
        if (retryableFailure) retryable = true;
        else deps.removePending(key);
      }
    } catch {
      // Re-reading or removing a marker can fail even after the cleanup finished.
    }
  }

  return { complete, retryable, pendingRecorded, steps };
}

export function hasPendingLocalCleanup(): boolean {
  return pendingKeys().some(key => readPendingFromStorage(key) !== null);
}

export function onPendingLocalCleanupChange(listener: () => void): () => void {
  const storageChanged = (event: StorageEvent) => {
    if (event.key === null || isPendingKey(event.key)) listener();
  };
  window.addEventListener(LOCAL_CLEANUP_CHANGED_EVENT, listener);
  window.addEventListener('storage', storageChanged);
  return () => {
    window.removeEventListener(LOCAL_CLEANUP_CHANGED_EVENT, listener);
    window.removeEventListener('storage', storageChanged);
  };
}

let retryInFlight: Promise<LocalCleanupResult | null> | null = null;

/**
 * Resume a snapshot of pending requests while signed out. A live session or newer
 * request stops a stale retry before the next step. Resumed jobs preserve the
 * device-wide Auth preference and any newer Trusted Device grant.
 */
export function retryPendingLocalCleanup(): Promise<LocalCleanupResult | null> {
  if (retryInFlight) return retryInFlight;
  retryInFlight = (async () => {
    let outcome: LocalCleanupResult | null = null;
    for (const key of pendingKeys()) {
      if (useAuthStore.getState().user) break;
      const pending = readPendingFromStorage(key);
      if (!pending) {
        removePendingFromStorage(key);
        continue;
      }
      const result = await executeCleanup(pending, defaultDeps, key, pending, true, true);
      if (!result.complete) {
        console.warn('[localCleanup] retry did not finish', {
          retryable: result.retryable,
          failed: result.steps.filter(step => !step.ok).map(step => step.id),
        });
      }
      if (!outcome || outcome.complete) outcome = result;
    }
    return outcome;
  })().finally(() => {
    retryInFlight = null;
  });
  return retryInFlight;
}

/** Test-only: forget the in-flight retry so cases cannot share it. */
export function resetLocalCleanupForTests(): void {
  retryInFlight = null;
}
