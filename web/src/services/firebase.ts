import { hasQueuedWrites, queuedWritesOf, releaseQueuedWrites, waitForTrackedWrites, type OutstandingWrite } from '@/services/queuedWrites';
import { hasCriticalOperations, waitForCriticalOperations } from '@/services/staleBuild';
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
export const PERSISTENT_STORAGE_KEY = 'ausgegeben-trusted-device-persistence';
const HISTORY_CONSENT_KEY = 'ausgegeben-history-storage-consent';
const PERSISTENT_AUTH_KEY = 'ausgegeben-trusted-device-auth';
const PERSISTENT_STORAGE_OWNER_KEY = 'ausgegeben-trusted-device-owner';
const FIRESTORE_STORAGE_RETAINED_KEY = 'ausgegeben-firestore-storage-retained';
/**
 * Databases that never hold ledger rows or queued writes: our own stores (cleared by their
 * own cleanup steps) and the Firebase SDK's Auth, App Check and usage bookkeeping. Every
 * signed-in session creates some of them, so they say nothing about a Firestore cache.
 * An unlisted name still counts as possible Firestore storage.
 */
const NON_FIRESTORE_DATABASES = new Set([
  'ausgegeben-all-time-history-v1',
  'ausgegeben-operations',
  'firebaseLocalStorageDb',
  'firebase-app-check-database',
  'firebase-heartbeat-database',
]);
const FIRESTORE_STORAGE_RETAINED_EVENT = 'ausgegeben:firestore-storage-retained';
let firestoreOwner: string | null = null;
let firestoreConsent: string | null = null;
let revocationTransition: Promise<void> | null = null;
let firestoreStorageRetained = false;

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

export function resetFirebaseAuthForTests(instance: Auth | null = null): void {
  auth = instance;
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

// Keep server-only history traversal out of the full SDK's IndexedDB cache.
let onlineFirestore: Promise<{
  sdk: typeof import('firebase/firestore/lite');
  db: import('firebase/firestore/lite').Firestore;
}> | undefined;

export async function getFirebaseOnlineFirestore(expectedUid: string, expectedApp: FirebaseApp) {
  // The online reader belongs to the already active Auth/Firestore pair. A caller
  // with an injected Firestore must not initialize a separate configured app.
  const identity = auth;
  if (identity?.app !== expectedApp || identity.currentUser?.uid !== expectedUid) return null;
  onlineFirestore ??= import('firebase/firestore/lite').then(sdk => {
    const db = sdk.getFirestore(identity.app);
    if (useEmulators) {
      const { host, port } = emulatorHost(import.meta.env.VITE_FIRESTORE_EMULATOR_HOST, '127.0.0.1:8080');
      sdk.connectFirestoreEmulator(db, host, port);
    }
    return { sdk, db };
  }).catch(error => {
    onlineFirestore = undefined;
    throw error;
  });
  const reader = await onlineFirestore;
  return identity.currentUser?.uid === expectedUid ? reader : null;
}

export async function prepareFirebaseFirestore(): Promise<void> {
  firestoreSdk ??= await import('firebase/firestore');
}

export function getFirebaseFirestore(): Firestore | null {
  const sdk = firestoreSdk;
  if (!sdk) return null;
  const firebaseApp = getFirebaseApp();
  if (!firebaseApp) return null;
  const uid = auth?.currentUser?.uid ?? null;
  if (firestore && firestoreCachePersistent && firestoreOwner !== uid) {
    if (hasQueuedWrites()) {
      flagRetainedFirestoreStorage();
      return null;
    }
    // terminate only releases the SDK client resources. The persistent queue
    // remains available when its owner returns. A memory queue stays on its
    // original instance so that auth changes do not discard it.
    const previous = firestore;
    firestore = null;
    void sdk.terminate(previous).catch(() => flagRetainedFirestoreStorage());
  }
  if (!firestore) {
    // Sensitive financial persistence is explicit trusted-device consent. The default
    // memory cache supports an active offline session but leaves nothing for a later
    // browser restart; IndexedDB is enabled only after the user opts in.
    // Must be the FIRST call that touches Firestore for this app instance:
    // initializeFirestore throws if getFirestore() was already called for `app`.
    firestoreOwner = uid;
    firestoreConsent = getHistoryStorageConsent();
    firestoreCachePersistent = uid !== null && firestoreConsent !== null;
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

/** Longest wait for IndexedDB to show the previous account's queue. */
const HANDOVER_TIMEOUT_MS = 5_000;

/** The parts of a record in the SDK's `mutations` store that identify a queued write. */
interface StoredBatch {
  localWriteTimeMs: number;
  mutations: Array<{ update?: { name?: string }; delete?: string }>;
}

/**
 * Whether each of `writes` has a stored record of its own: same document, stored no earlier
 * than the write was submitted. Older queued writes, even of the same document, don't count.
 */
function areWritesStored(writes: OutstandingWrite[], stored: StoredBatch[], documentRoot: string): boolean {
  const unmatched = [...stored];
  // Latest first: a record that is new enough for one write also is for every earlier one.
  return [...writes].sort((a, b) => b.submittedAt - a.submittedAt).every(write => {
    if (write.path === null) return false;
    const name = documentRoot + write.path;
    const match = unmatched.findIndex(batch => batch.localWriteTimeMs >= write.submittedAt
      && batch.mutations.some(mutation => mutation.update?.name === name || mutation.delete === name));
    if (match === -1) return false;
    unmatched.splice(match, 1);
    return true;
  });
}

/**
 * Whether IndexedDB holds these queued `writes` of `uid`. Trusted-device storage can fall
 * back to memory without telling the app, and closing that instance would drop them, while
 * writes from earlier visits may still be on disk. This reads the SDK's own `mutations`
 * store (one record per write); if a later SDK lays it out differently, the answer is no
 * and the instance is kept.
 */
async function isQueueOnDisk(uid: string, writes: OutstandingWrite[]): Promise<boolean> {
  const { name, options } = getFirebaseApp()!;
  const dbName = `firestore/${name}/${options.projectId}/main`;
  const documentRoot = `projects/${options.projectId}/databases/(default)/documents/`;
  let expired = false;
  const read = async (): Promise<boolean> => {
    // Opening a database that is not there would create it.
    if (!(await indexedDB.databases()).some(entry => entry.name === dbName) || expired) return false;
    return new Promise<boolean>((resolve, reject) => {
      const open = indexedDB.open(dbName);
      open.onupgradeneeded = () => open.transaction?.abort();
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        try {
          const queued = db.transaction('mutations').objectStore('mutations')
            .index('userMutationsIndex').getAll(IDBKeyRange.bound([uid], [uid, []]));
          queued.onsuccess = () => {
            try {
              resolve(areWritesStored(writes, queued.result as StoredBatch[], documentRoot));
            } catch (error) {
              reject(error);
            }
          };
          queued.onerror = () => reject(queued.error);
        } catch (error) {
          reject(error);
        } finally {
          // Takes effect once the transaction above has finished.
          db.close();
        }
      };
    });
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>(resolve => {
    timer = setTimeout(() => { expired = true; resolve(false); }, HANDOVER_TIMEOUT_MS);
  });
  try {
    return await Promise.race([read(), timeout]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * True when the signed-in account cannot get a Firestore instance yet, because the previous
 * account's trusted-device instance still has unsent writes (see getFirebaseFirestore).
 */
export function needsFirestoreHandover(): boolean {
  const uid = auth?.currentUser?.uid;
  return uid !== undefined && firestore !== null && firestoreCachePersistent
    && firestoreOwner !== uid && hasQueuedWrites();
}

/**
 * Close the previous account's instance once its unsent writes are known to be on disk, where
 * they wait for that account to return. Otherwise it stays open, and the signed-in account
 * goes without Firestore until the page is reloaded.
 */
export async function completeFirestoreHandover(): Promise<void> {
  const previous = firestore;
  const owner = firestoreOwner;
  if (!needsFirestoreHandover() || !previous || !owner || !firestoreSdk) return;
  const writes = queuedWritesOf(owner);
  if (writes.length === 0 || !(await isQueueOnDisk(owner, writes))) return;
  if (firestore !== previous || !needsFirestoreHandover()) return;
  firestore = null;
  releaseQueuedWrites(owner);
  // Tells the user that data remains on this device, and how to recover it.
  flagRetainedFirestoreStorage();
  void firestoreSdk.terminate(previous).catch(() => {});
}

export class FirestoreStorageRetainedError extends Error {
  constructor() {
    super('firestore_storage_retained');
    this.name = 'FirestoreStorageRetainedError';
  }
}

function flagRetainedFirestoreStorage(): void {
  firestoreStorageRetained = true;
  try {
    localStorage.setItem(FIRESTORE_STORAGE_RETAINED_KEY, 'true');
  } catch {
    // The current page still surfaces the failure when preferences are blocked.
  }
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(FIRESTORE_STORAGE_RETAINED_EVENT));
}

export function hasRetainedFirestoreStorage(): boolean {
  try {
    return firestoreStorageRetained || localStorage.getItem(FIRESTORE_STORAGE_RETAINED_KEY) === 'true';
  } catch {
    return firestoreStorageRetained;
  }
}

export function onRetainedFirestoreStorageChange(listener: () => void): () => void {
  const storageChanged = (event: StorageEvent) => {
    if (event.key === FIRESTORE_STORAGE_RETAINED_KEY || event.key === null) listener();
  };
  window.addEventListener(FIRESTORE_STORAGE_RETAINED_EVENT, listener);
  window.addEventListener('storage', storageChanged);
  return () => {
    window.removeEventListener(FIRESTORE_STORAGE_RETAINED_EVENT, listener);
    window.removeEventListener('storage', storageChanged);
  };
}

/**
 * The SDK can wait for already submitted writes of the current UID. It cannot
 * prove an origin-wide queue is empty, so never request destructive erasure.
 * The standard catalog can prove absence when every database is known not to be Firestore's.
 */
export async function clearLocalFirestoreCache(): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  let absent = false;
  try {
    absent = !isFirestoreCachePersistent() && typeof indexedDB.databases === 'function'
      && (await indexedDB.databases()).every(db =>
        db.name !== undefined && NON_FIRESTORE_DATABASES.has(db.name));
  } catch {
    // Inaccessible storage cannot establish an empty SDK cache.
  }
  if (absent) {
    firestoreStorageRetained = false;
    try { localStorage.removeItem(FIRESTORE_STORAGE_RETAINED_KEY); } catch { /* preference unavailable */ }
    if (typeof window !== 'undefined') window.dispatchEvent(new Event(FIRESTORE_STORAGE_RETAINED_EVENT));
    return;
  }
  flagRetainedFirestoreStorage();
  throw new FirestoreStorageRetainedError();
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

function readStorageGrant(): { owner: string; id: string } | null {
  try {
    const value = localStorage.getItem(PERSISTENT_STORAGE_KEY);
    if (!value) return null;
    // Previously issued grants are valid only when both the owner and grant
    // token were written. A historical boolean alone cannot identify its owner.
    const grant = value === 'true'
      ? { owner: localStorage.getItem(PERSISTENT_STORAGE_OWNER_KEY), id: localStorage.getItem(HISTORY_CONSENT_KEY) }
      : JSON.parse(value);
    return grant && typeof grant.owner === 'string' && grant.owner.length > 0
      && typeof grant.id === 'string' && grant.id.length > 0 ? grant : null;
  } catch {
    return null;
  }
}

export function hasDeviceStorageGrant(): boolean {
  return readStorageGrant() !== null;
}

export function isPersistentStorageEnabled(): boolean {
  return getHistoryStorageConsent() !== null;
}

/** Capture the grant so an older asynchronous history session cannot write after re-consent. */
export function getHistoryStorageConsent(): string | null {
  const grant = readStorageGrant();
  return grant && auth?.currentUser?.uid === grant.owner ? grant.id : null;
}

export function hasPendingFirestoreRevocation(): boolean {
  return isFirestoreCachePersistent() && firestoreOwner === auth?.currentUser?.uid
    && firestoreConsent !== getHistoryStorageConsent();
}

/** Restart listeners with memory storage after this tab's active write fences settle. */
export function finishFirestoreRevocation(): Promise<void> {
  const online = () => navigator.onLine !== false;
  if (!hasPendingFirestoreRevocation() || !firestore || !firestoreSdk || !online()) {
    return Promise.resolve();
  }
  if (revocationTransition) return revocationTransition;
  const sdk = firestoreSdk;
  const active = firestore;
  const needsRestart = () => firestore === active && hasPendingFirestoreRevocation();
  revocationTransition = (async () => {
    try {
      while (needsRestart() && online()) {
        await Promise.all([sdk.waitForPendingWrites(active), waitForTrackedWrites(), waitForCriticalOperations()]);
        if (needsRestart() && !hasQueuedWrites() && !hasCriticalOperations() && online()) {
          window.location.reload();
          return;
        }
      }
    } catch {
      // The SDK rejects its acknowledgement fence on auth changes. A later
      // focus/reconnect or an explicit retry can reassess the current instance.
    } finally {
      revocationTransition = null;
    }
  })();
  return revocationTransition;
}

export async function setPersistentStorageEnabled(enabled: boolean): Promise<void> {
  const user = auth?.currentUser;
  if (!user) throw new Error('storage_consent_requires_account');
  const grant = readStorageGrant();
  const { purgeUntrustedAllTimeHistory } = await import('@/services/allTimeHistoryStore');
  if (enabled && grant?.owner !== user.uid) await purgeUntrustedAllTimeHistory();
  if (auth?.currentUser !== user) throw new Error('storage_consent_session_changed');
  const currentGrant = readStorageGrant();
  if (currentGrant?.owner !== grant?.owner || currentGrant?.id !== grant?.id) {
    throw new Error('storage_consent_changed_elsewhere');
  }
  try {
    if (enabled && grant?.owner !== user.uid) {
      const id = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
      localStorage.setItem(PERSISTENT_STORAGE_KEY, JSON.stringify({ owner: user.uid, id }));
    } else if (!enabled && (!grant || grant.owner === user.uid)) {
      if (isFirestoreCachePersistent()) flagRetainedFirestoreStorage();
      localStorage.removeItem(PERSISTENT_STORAGE_KEY);
      localStorage.removeItem(PERSISTENT_STORAGE_OWNER_KEY);
      localStorage.removeItem(HISTORY_CONSENT_KEY);
    }
  } catch {
    throw new Error('persistent_storage_preference_failed');
  }
  if (!enabled) {
    const results = await Promise.allSettled([
      purgeUntrustedAllTimeHistory(),
      clearLocalFirestoreCache(),
    ]);
    if (results[0].status === 'rejected') throw results[0].reason;
    if (results[1].status === 'rejected') throw results[1].reason;
  }
}

export function getStorageGrantIdForCleanup(uid: string): string | null {
  const grant = readStorageGrant();
  return grant && grant.owner === uid ? grant.id : null;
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
 * callers assess retained storage separately via clearLocalFirestoreCache().
 */
export function resetPersistentStorageEnabled(endingUid?: string, expectedGrant?: string | null): boolean {
  try {
    const grant = readStorageGrant();
    if (endingUid && grant && grant.owner !== endingUid) return true;
    if (grant && expectedGrant !== undefined && grant.id !== expectedGrant) return true;
    localStorage.removeItem(PERSISTENT_STORAGE_KEY);
    localStorage.removeItem(PERSISTENT_STORAGE_OWNER_KEY);
    localStorage.removeItem(HISTORY_CONSENT_KEY);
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
