import { initializeApp, type FirebaseApp } from 'firebase/app';
import {
  browserLocalPersistence,
  browserSessionPersistence,
  connectAuthEmulator,
  indexedDBLocalPersistence,
  initializeAuth,
  inMemoryPersistence,
  setPersistence,
  type Auth,
  type Persistence,
} from 'firebase/auth';
import type { Firestore } from 'firebase/firestore';
import {
  getToken as getAppCheckToken,
  initializeAppCheck,
  ReCaptchaEnterpriseProvider,
  type AppCheck,
} from 'firebase/app-check';

/**
 * Dev-only: point Auth/Firestore at the local emulators (firebase.emulator.json)
 * when running `vite --mode emulator` with VITE_FIREBASE_USE_EMULATORS=true.
 * Guarded by import.meta.env.DEV so production bundles can never opt in.
 */
const useEmulators = import.meta.env.DEV && import.meta.env.VITE_FIREBASE_USE_EMULATORS === 'true';

/**
 * `host:port` of a local emulator. Defaults match firebase.json; the overrides let the
 * suite run beside another project's emulators that already hold 9099/8080. Only read
 * inside `useEmulators` branches, so production bundles never contain these hosts.
 */
function emulatorHost(override: string | undefined, fallback: string): { host: string; port: number } {
  const [host, port] = (override?.trim() || fallback).split(':');
  return { host, port: Number(port) };
}

export const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY ?? '',
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN ?? '',
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID ?? '',
  appId: import.meta.env.VITE_FIREBASE_APP_ID ?? '',
};

export function isFirebaseConfigured(): boolean {
  return Boolean(firebaseConfig.apiKey && firebaseConfig.projectId && firebaseConfig.authDomain);
}

let app: FirebaseApp | null = null;
let auth: Auth | null = null;
let firestore: Firestore | null = null;
let firestoreSdk: typeof import('firebase/firestore') | undefined;
let firestoreCachePersistent = false;
let appCheck: AppCheck | null = null;
const CACHE_CLEAR_MESSAGE = 'clear-firestore-cache';
const STORAGE_REVOKE_MESSAGE = 'revoke-firestore-cache';
export const PERSISTENT_STORAGE_KEY = 'ausgegeben-trusted-device-persistence';
const HISTORY_CONSENT_KEY = 'ausgegeben-history-storage-consent';
const PERSISTENT_AUTH_KEY = 'ausgegeben-trusted-device-auth';
const cacheChannel = typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined'
  ? new BroadcastChannel('ausgegeben-firestore-lifecycle')
  : null;

/**
 * The account a lifecycle message is about. Messages carry `{ type, uid }`; a bare string is
 * the format of builds before account scoping, and a missing or empty uid means a sign-out
 * with no session. Both yield null, "unknown account", which receivers treat the old way:
 * as applying to them.
 */
export function readLifecycleMessage(data: unknown, type: string): { uid: string | null } | null {
  if (data === type) return { uid: null };
  if (typeof data !== 'object' || data === null) return null;
  const message = data as { type?: unknown; uid?: unknown };
  if (message.type !== type) return null;
  return { uid: typeof message.uid === 'string' && message.uid.length > 0 ? message.uid : null };
}

/**
 * Whether a tab must close its Firestore instance when another tab clears the cache as
 * account `endingUid` signs out. The on-disk cache is shared by every tab of the origin and
 * can only be deleted once no tab holds it open, so a tab using it always closes. A
 * memory-only instance shares nothing on disk: closing it for a different account's
 * sign-out only threw away that account's writes still waiting for the server (two
 * accounts side by side in session-only tabs).
 */
export function peerMustCloseFirestore(
  endingUid: string | null,
  currentUid: string | null,
  holdsPersistentCache: boolean,
): boolean {
  if (!endingUid || !currentUid || currentUid === endingUid) return true;
  return holdsPersistentCache;
}

/**
 * Replies to a cache-clear request (by its `requestId`) from a tab that must give up the
 * shared on-disk cache for ANOTHER account's sign-out. "hold" says it is sending its own
 * unsent writes first; "released" that it has closed its instance; "kept" that the writes
 * could not be sent in time, so it stays open and the wipe has to wait.
 */
export const CACHE_CLEAR_HOLD = 'clear-firestore-cache-hold';
export const CACHE_CLEAR_RELEASED = 'clear-firestore-cache-released';
export const CACHE_CLEAR_KEPT = 'clear-firestore-cache-kept';
/** How long a peer tries to send its unsent writes before keeping its cache open. */
export const PEER_FLUSH_TIMEOUT_MS = 8_000;
/** How long the clearing tab waits for holding peers; below the cleanup step's 20 s. */
export const PEER_RELEASE_TIMEOUT_MS = 10_000;
/** Minimum wait for peers, also the time older builds get to close without replying. */
const PEER_CLOSE_GRACE_MS = 250;

interface LifecycleChannel {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
}

function readRequestId(data: unknown): string | null {
  if (typeof data !== 'object' || data === null) return null;
  const requestId = (data as { requestId?: unknown }).requestId;
  return typeof requestId === 'string' && requestId.length > 0 ? requestId : null;
}

/**
 * A tab of another account that holds the shared on-disk cache. Closing it straight away
 * threw away its writes still waiting for the server, because the clearing tab then
 * deletes the cache they are queued in. It sends them first, and closes only once they
 * have reached the server; if they cannot (offline), it stays open, and the clearing tab
 * leaves the wipe pending for a later retry instead of losing them.
 */
export async function closeAfterFlushForPeer(
  channel: LifecycleChannel,
  requestId: string,
  flush: () => Promise<unknown>,
  close: () => Promise<void>,
  timeoutMs = PEER_FLUSH_TIMEOUT_MS,
  allowRejectedFlush = true,
): Promise<boolean> {
  channel.postMessage({ type: CACHE_CLEAR_HOLD, requestId });
  let timer: ReturnType<typeof setTimeout> | undefined;
  // On trust revocation a user change is insufficient proof that the former
  // account's persisted writes have reached the server.
  const flushed = await Promise.race([
    flush().then(() => true, () => allowRejectedFlush),
    new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
  ]);
  clearTimeout(timer);
  if (!flushed) {
    console.warn('[firebase] unsent writes could not be flushed; keeping this tab’s offline cache');
    channel.postMessage({ type: CACHE_CLEAR_KEPT, requestId });
    return false;
  }
  try {
    await close();
  } finally {
    channel.postMessage({ type: CACHE_CLEAR_RELEASED, requestId });
  }
  return true;
}

/**
 * Resolves once every peer that answered request `requestId` with "hold" has released
 * the cache (true), or false when one kept it or the wait timed out. Waits at least the
 * grace period, so peers that close without replying (older builds) still get it.
 */
export function waitForPeerRelease(
  channel: LifecycleChannel,
  requestId: string,
  graceMs = PEER_CLOSE_GRACE_MS,
  timeoutMs = PEER_RELEASE_TIMEOUT_MS,
): Promise<boolean> {
  return new Promise((resolve) => {
    let holds = 0;
    let graceOver = false;
    let done = false;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const finish = (released: boolean) => {
      if (done) return;
      done = true;
      channel.removeEventListener('message', onMessage);
      timers.forEach(clearTimeout);
      resolve(released);
    };
    const onMessage = (event: MessageEvent) => {
      if (readRequestId(event.data) !== requestId) return;
      const type = (event.data as { type?: unknown }).type;
      if (type === CACHE_CLEAR_HOLD) holds++;
      else if (type === CACHE_CLEAR_KEPT) finish(false);
      else if (type === CACHE_CLEAR_RELEASED) {
        holds = Math.max(0, holds - 1);
        if (graceOver && holds === 0) finish(true);
      }
    };
    channel.addEventListener('message', onMessage);
    timers.push(setTimeout(() => {
      graceOver = true;
      if (holds === 0) finish(true);
    }, graceMs));
    timers.push(setTimeout(() => finish(holds === 0), timeoutMs));
  });
}

cacheChannel?.addEventListener('message', (event) => {
  const revocation = readLifecycleMessage(event.data, STORAGE_REVOKE_MESSAGE);
  const message = revocation ?? readLifecycleMessage(event.data, CACHE_CLEAR_MESSAGE);
  if (!message) return;
  const currentUid = auth?.currentUser?.uid ?? null;
  const holdsPersistentCache = firestore !== null && firestoreCachePersistent;
  if (revocation ? !holdsPersistentCache : !peerMustCloseFirestore(message.uid, currentUid, holdsPersistentCache)) return;
  const requestId = readRequestId(event.data);
  const db = firestore;
  const sdk = firestoreSdk;
  if (requestId && (revocation || (message.uid && currentUid && currentUid !== message.uid)) && db && sdk) {
    void closeAfterFlushForPeer(cacheChannel, requestId, () => sdk.waitForPendingWrites(db), async () => {
      // The clearing tab deletes the cache once every peer has let go of it.
      if (firestore === db) firestore = null;
      await sdk.terminate(db);
    }, PEER_FLUSH_TIMEOUT_MS, !revocation).catch((error) => {
      console.warn('[firebase] another tab requested cache clearing, but closing failed', error);
    });
    return;
  }
  void clearLocalFirestoreCache(false).catch((error) => {
    console.warn('[firebase] another tab requested cache clearing, but it failed', error);
  });
});

/**
 * Cross-tab session invalidation (AUTH-2).
 *
 * Under the default session-only persistence, Firebase Auth's own `browserSessionPersistence`
 * has no cross-tab sync (sessionStorage cannot be shared between windows, and the SDK
 * documents this — its `_addListener` is a deliberate no-op). A tab that did not itself
 * call signOut/deleteAccount never observes the change via `onAuthStateChanged`, so it can
 * keep rendering as signed in and keep issuing Firestore writes indefinitely.
 *
 * This channel is a fallback specifically for that gap, independent of which persistence
 * mode is active — if `BroadcastChannel` is unsupported, tabs sharing `browserLocalPersistence`
 * or `indexedDBLocalPersistence` still get Firebase's own built-in cross-tab sync for free;
 * only session-only tabs on such a browser would miss the signal.
 */
const AUTH_LIFECYCLE_MESSAGE = 'session-invalidated';
export const SESSION_INVALIDATED_KEY = 'ausgegeben-session-invalidated';
const authLifecycleChannel = typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined'
  ? new BroadcastChannel('ausgegeben-auth-lifecycle')
  : null;

function parseSessionInvalidationRecord(raw: string | null): { uid: string | null; at: number } | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { uid?: unknown; at?: unknown };
    if (typeof parsed !== 'object' || parsed === null) return null;
    const uid = typeof parsed.uid === 'string' && parsed.uid.length > 0 ? parsed.uid : null;
    const at = typeof parsed.at === 'number' && Number.isFinite(parsed.at) ? parsed.at : 0;
    return { uid, at };
  } catch {
    return null;
  }
}

/**
 * Reads the persisted timestamp of the most recent cross-tab sign-out/account-deletion
 * signal applying to `uid` (or any account when the signal carried no uid). Used on
 * tab resume (`visibilitychange` / `pageshow` / `focus`) to catch invalidations that
 * fired while a mobile tab or PWA was frozen/suspended and missed `BroadcastChannel`.
 */
export function readSessionInvalidation(uid: string): number | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    const rec = parseSessionInvalidationRecord(localStorage.getItem(SESSION_INVALIDATED_KEY));
    if (!rec) return null;
    if (rec.uid !== null && rec.uid !== uid) return null;
    return rec.at;
  } catch {
    return null;
  }
}

/**
 * Tell every other tab that this tab just signed out of, or deleted, account `uid`. Tabs
 * signed in to a different account ignore it: under session-only persistence each tab has
 * its own session, and the old unscoped message signed out every account open in the
 * browser. An empty uid (a sign-out with no session) reaches every tab.
 *
 * Also writes a durable `localStorage` marker so tabs without `BroadcastChannel` (via the
 * `storage` event) and frozen/suspended tabs (on resume) still observe the invalidation.
 */
export function broadcastSessionInvalidated(uid: string): void {
  authLifecycleChannel?.postMessage({ type: AUTH_LIFECYCLE_MESSAGE, uid });
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(
        SESSION_INVALIDATED_KEY,
        JSON.stringify({ uid: uid || null, at: Date.now() }),
      );
    } catch {
      // Best-effort durable fallback; BroadcastChannel already fired above.
    }
  }
}

/**
 * Run `handler` whenever another tab broadcasts a sign-out/account deletion via either
 * `BroadcastChannel` or the `localStorage` `storage` event fallback. Returns an
 * unsubscribe function.
 */
export function onSessionInvalidatedBroadcast(handler: (uid: string | null) => void): () => void {
  const cleanups: Array<() => void> = [];
  if (authLifecycleChannel) {
    const listener = (event: MessageEvent) => {
      const message = readLifecycleMessage(event.data, AUTH_LIFECYCLE_MESSAGE);
      if (message) handler(message.uid);
    };
    authLifecycleChannel.addEventListener('message', listener);
    cleanups.push(() => authLifecycleChannel.removeEventListener('message', listener));
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    const storageListener = (event: StorageEvent) => {
      if (event.key !== SESSION_INVALIDATED_KEY || !event.newValue) return;
      const rec = parseSessionInvalidationRecord(event.newValue);
      if (rec) handler(rec.uid);
    };
    window.addEventListener('storage', storageListener);
    cleanups.push(() => window.removeEventListener('storage', storageListener));
  }
  return () => {
    for (const fn of cleanups) fn();
  };
}

export function getFirebaseApp(): FirebaseApp | null {
  if (!isFirebaseConfigured()) return null;
  if (!app) {
    app = initializeApp({
      apiKey: firebaseConfig.apiKey,
      authDomain: firebaseConfig.authDomain,
      projectId: firebaseConfig.projectId,
      appId: firebaseConfig.appId,
    });
    const appCheckKey = import.meta.env.VITE_FIREBASE_APP_CHECK_KEY?.trim();
    if (appCheckKey) {
      if (!appCheck) {
        appCheck = initializeAppCheck(app, {
          provider: new ReCaptchaEnterpriseProvider(appCheckKey),
          isTokenAutoRefreshEnabled: true,
        });
      }
    } else if (import.meta.env.PROD) {
      // Fail closed: production must ship with reCAPTCHA Enterprise so Console
      // enforcement of Auth/Firestore App Check cannot brick legitimate clients.
      throw new Error(
        '[firebase] VITE_FIREBASE_APP_CHECK_KEY is required in production. ' +
          'Set the reCAPTCHA Enterprise site key, then enforce App Check in Firebase Console.',
      );
    } else {
      console.warn(
        '[firebase] App Check skipped (no VITE_FIREBASE_APP_CHECK_KEY). ' +
          'Required for production builds; add it before enforcing App Check in Firebase Console.',
      );
    }
  }
  return app;
}

/**
 * The persistence hierarchy is searched in order for an existing session, and any
 * user found in a lower entry is migrated up to the first entry. The non-persistent
 * hierarchy therefore contains only non-durable persistences (AUTH-4): including the
 * IndexedDB/localStorage options as fallbacks would let initialization discover a
 * leftover durable session and pull it back in even though the user never opted into
 * persistent auth on this load. browserSessionPersistence is available in every
 * supported browser; inMemoryPersistence is the last resort for environments where
 * even sessionStorage is unavailable (or blocked), which degrades to per-load-only
 * auth rather than silently regaining durable storage.
 *
 * The persistent (explicit opt-in) hierarchy keeps its durable-first ordering.
 */
export function getAuthPersistenceHierarchy(isPersistent = isPersistentAuthEnabled()): Persistence[] {
  return isPersistent
    ? [indexedDBLocalPersistence, browserLocalPersistence, browserSessionPersistence, inMemoryPersistence]
    : [browserSessionPersistence, inMemoryPersistence];
}

export function resetFirebaseAuthForTests(): void {
  auth = null;
}

export function getFirebaseAuth(): Auth | null {
  const firebaseApp = getFirebaseApp();
  if (!firebaseApp) return null;
  if (!auth) {
    auth = initializeAuth(firebaseApp, {
      persistence: getAuthPersistenceHierarchy(),
    });
    if (useEmulators) {
      const { host, port } = emulatorHost(import.meta.env.VITE_FIREBASE_AUTH_EMULATOR_HOST, '127.0.0.1:9099');
      connectAuthEmulator(auth, `http://${host}:${port}`, { disableWarnings: true });
    }
  }
  return auth;
}

export async function prepareFirebaseFirestore(): Promise<void> {
  firestoreSdk ??= await import('firebase/firestore');
}

export function getFirebaseFirestore(): Firestore | null {
  const sdk = firestoreSdk;
  if (!sdk) return null;
  const firebaseApp = getFirebaseApp();
  if (!firebaseApp) return null;
  if (!firestore) {
    // Sensitive financial persistence is explicit trusted-device consent. The default
    // memory cache supports an active offline session but leaves nothing for a later
    // browser restart; IndexedDB is enabled only after the user opts in.
    // Must be the FIRST call that touches Firestore for this app instance:
    // initializeFirestore throws if getFirestore() was already called for `app`.
    firestoreCachePersistent = isPersistentStorageEnabled();
    firestore = sdk.initializeFirestore(firebaseApp, {
      localCache: firestoreCachePersistent
        ? sdk.persistentLocalCache({ tabManager: sdk.persistentMultipleTabManager() })
        : sdk.memoryLocalCache(),
    });
    if (useEmulators) {
      const { host, port } = emulatorHost(import.meta.env.VITE_FIRESTORE_EMULATOR_HOST, '127.0.0.1:8080');
      sdk.connectFirestoreEmulator(firestore, host, port);
    }
  }
  return firestore;
}

/**
 * Drop the IndexedDB offline cache after sign-out / account deletion so the
 * next person on a shared browser does not see prior expenses from disk.
 * Coordinates termination with current app tabs and rejects when local erasure cannot
 * be confirmed. Firebase does not promise secure overwrite; this only removes the SDK
 * cache and makes any failure visible to the caller.
 */
export async function clearLocalFirestoreCache(
  notifyOtherTabs = true,
  endingUid: string | null = null,
  revokingTrust = false,
): Promise<void> {
  // Server-side rendering and unit-test runtimes have no browser database to erase.
  if (typeof indexedDB === 'undefined') return;
  const sdk = firestoreSdk ?? await import('firebase/firestore');
  firestoreSdk = sdk;
  let peersReleased = true;
  if (notifyOtherTabs && cacheChannel) {
    // `endingUid` names the account whose session is ending, so memory-only tabs of other
    // accounts keep their instance (peerMustCloseFirestore). Null: every tab closes.
    // Tabs of other accounts on the on-disk cache send their unsent writes before letting
    // go of it (closeAfterFlushForPeer); wait for them before deleting it.
    const requestId = typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random()}`;
    const released = waitForPeerRelease(cacheChannel, requestId);
    cacheChannel.postMessage({ type: revokingTrust ? STORAGE_REVOKE_MESSAGE : CACHE_CLEAR_MESSAGE, uid: endingUid, requestId });
    peersReleased = await released;
  }
  // IndexedDB may predate this page load even when no Firestore singleton has been
  // requested yet. Initialize solely so the SDK can terminate and clear that cache.
  const db = firestore ?? getFirebaseFirestore();
  if (!db) {
    if (!peersReleased) throw new Error('local_cache_clear_deferred');
    return;
  }
  if (revokingTrust) {
    if (!peersReleased) throw new Error('local_cache_clear_deferred');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        sdk.waitForPendingWrites(db),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('local_cache_clear_deferred')), PEER_FLUSH_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  firestore = null;
  await sdk.terminate(db);
  // Another account's tab could not send its writes: deleting the cache now would drop
  // them. Fail the step, so the cleanup marker stays and a later launch retries the wipe.
  if (!peersReleased) throw new Error('local_cache_clear_deferred');
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await sdk.clearIndexedDbPersistence(db);
      return;
    } catch (error) {
      lastError = error;
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    }
  }
  throw new Error('local_cache_clear_failed', { cause: lastError });
}

/** Token for trusted custom backends. Missing App Check means the report is dropped. */
export async function getBackendAppCheckToken(): Promise<string | null> {
  getFirebaseApp();
  if (!appCheck) return null;
  try {
    return (await getAppCheckToken(appCheck, false)).token;
  } catch {
    return null;
  }
}

/** Persistent financial caches are opt-in for devices the user explicitly trusts. */
/**
 * Whether this tab's Firestore instance keeps its write queue on disk. Fixed when the
 * instance is created, so it can differ from the trusted-device preference until the
 * next reload. False means a write still waiting for the server lives only in this
 * tab's memory.
 */
export function isFirestoreCachePersistent(): boolean {
  return firestore !== null && firestoreCachePersistent;
}

export function isPersistentStorageEnabled(): boolean {
  try {
    return localStorage.getItem(PERSISTENT_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

/** Capture the grant so an older asynchronous history session cannot write after re-consent. */
export function getHistoryStorageConsent(): string | null {
  try {
    if (!isPersistentStorageEnabled()) return null;
    return localStorage.getItem(HISTORY_CONSENT_KEY) ?? 'legacy';
  } catch {
    return null;
  }
}

export async function setPersistentStorageEnabled(enabled: boolean): Promise<void> {
  const { purgeUntrustedAllTimeHistory } = await import('@/services/allTimeHistoryStore');
  if (enabled && !isPersistentStorageEnabled()) await purgeUntrustedAllTimeHistory();
  try {
    if (enabled) {
      if (!isPersistentStorageEnabled()) {
        const grantId = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
        localStorage.setItem(HISTORY_CONSENT_KEY, grantId);
      }
      localStorage.setItem(PERSISTENT_STORAGE_KEY, 'true');
    } else {
      localStorage.removeItem(PERSISTENT_STORAGE_KEY);
    }
  } catch {
    throw new Error('persistent_storage_preference_failed');
  }
  if (!enabled) {
    const results = await Promise.allSettled([
      purgeUntrustedAllTimeHistory(),
      clearLocalFirestoreCache(true, null, true),
    ]);
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }
}

/**
 * Best-effort reset of the "trusted device" preference — never throws, matching
 * setPersistentAuthEnabled's pattern. Callers that need the stricter, error-surfacing
 * behavior (the explicit Settings toggle) should use setPersistentStorageEnabled
 * instead; this is for sign-out/account deletion, which must remain robust even when
 * storage access itself is failing.
 *
 * Consent to durable, on-disk Firestore caching must not carry from one account to the
 * next on a shared browser — see AUTH-1. Does not itself clear the Firestore cache;
 * callers already do that separately via clearLocalFirestoreCache().
 */
export function resetPersistentStorageEnabled(): boolean {
  try {
    localStorage.removeItem(PERSISTENT_STORAGE_KEY);
    return true;
  } catch {
    // Ignore storage quota or access errors; the caller reports failure.
    return false;
  }
}

/**
 * Authentication persistence is session-based by default so shared computers
 * do not retain an active account session after closing the browser.
 * Persistent auth across restarts is opt-in and independent from Firestore storage cache.
 */
export function isPersistentAuthEnabled(): boolean {
  try {
    return localStorage.getItem(PERSISTENT_AUTH_KEY) === 'true';
  } catch {
    return false;
  }
}

export function setPersistentAuthEnabled(enabled: boolean): boolean {
  try {
    if (enabled) {
      localStorage.setItem(PERSISTENT_AUTH_KEY, 'true');
    } else {
      localStorage.removeItem(PERSISTENT_AUTH_KEY);
    }
    return true;
  } catch {
    // Ignore storage quota or access errors; the caller reports failure.
    return false;
  }
}

/**
 * Purges residual Firebase Auth keys from web storage so that no account
 * tokens remain in localStorage when operating in session-only mode or after signing out.
 * Returns false when storage access itself failed, so account cleanup can report it.
 */
export function clearResidualAuthStorage(endingUid?: string | null): boolean {
  if (typeof localStorage === 'undefined') return true;
  try {
    const scopedUid = typeof endingUid === 'string' && endingUid.length > 0 ? endingUid : null;
    const authUserKeysToRemove: string[] = [];
    const appNameKeys: string[] = [];
    let remainingOtherAuthUsers = 0;

    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key) continue;
      if (key.startsWith('firebase:authUser')) {
        if (!scopedUid) {
          authUserKeysToRemove.push(key);
        } else {
          const raw = localStorage.getItem(key);
          let keyUid: string | null = null;
          if (raw) {
            try {
              const parsed = JSON.parse(raw) as { uid?: unknown };
              if (typeof parsed?.uid === 'string' && parsed.uid.length > 0) keyUid = parsed.uid;
            } catch {
              keyUid = null;
            }
          }
          if (keyUid === null || keyUid === scopedUid) {
            authUserKeysToRemove.push(key);
          } else {
            remainingOtherAuthUsers += 1;
          }
        }
      } else if (key.startsWith('firebase:appName')) {
        appNameKeys.push(key);
      }
    }

    for (const key of authUserKeysToRemove) {
      localStorage.removeItem(key);
    }
    if (remainingOtherAuthUsers === 0) {
      for (const key of appNameKeys) {
        localStorage.removeItem(key);
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Applies the requested persistence target to the active Auth instance.
 */
export async function setAuthPersistenceTarget(authInstance: Auth, persistent: boolean): Promise<void> {
  const target = persistent
    ? (typeof indexedDB !== 'undefined' ? indexedDBLocalPersistence : browserLocalPersistence)
    : browserSessionPersistence;
  await setPersistence(authInstance, target);
  setPersistentAuthEnabled(persistent);
  if (!persistent) {
    clearResidualAuthStorage();
  }
}
