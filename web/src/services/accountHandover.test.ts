import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Account A leaves a write unsent and its session ends from another tab, then B signs in
 * here. Runs the real Firestore SDK on a fake IndexedDB; the backend is unreachable, so no
 * write is ever acknowledged.
 */
vi.mock('firebase/auth', async (original) => ({
  ...(await original<typeof import('firebase/auth')>()),
  signOut: vi.fn().mockResolvedValue(undefined),
}));

type Services = Awaited<ReturnType<typeof load>>;
let services: Services;
let consoleWarn: ReturnType<typeof vi.spyOn>;

async function load() {
  vi.resetModules();
  const firebase = await import('./firebase');
  const queued = await import('./queuedWrites');
  const { useAuthStore } = await import('./authStore');
  const { authService } = await import('./authService');
  const sdk = await import('firebase/firestore');
  return { firebase, queued, useAuthStore, authService, sdk };
}

/** What `onAuthStateChanged` and Firestore's credentials provider report for `uid`. */
let currentUid: string | null = null;
let credentialListeners: Array<(token: string | null) => void> = [];

function switchTo(uid: string | null): void {
  currentUid = uid;
  const user = uid ? { uid, email: null, displayName: null, emailVerified: true } : null;
  services.firebase.resetFirebaseAuthForTests({ currentUser: user } as import('firebase/auth').Auth);
  services.useAuthStore.setState({ user });
  for (const listener of credentialListeners) listener(uid && 'token');
}

function trustDevice(uid: string): void {
  localStorage.setItem(services.firebase.PERSISTENT_STORAGE_KEY, JSON.stringify({ owner: uid, id: `grant-${uid}` }));
}

/** Queue a write as the current account and wait until the local view holds it. */
async function queueWrite(id: string): Promise<void> {
  const { sdk, firebase, queued } = services;
  const ref = sdk.doc(firebase.getFirebaseFirestore()!, 'users', currentUid!, 'expenses', id);
  const ack = sdk.setDoc(ref, { note: id });
  ack.catch(() => {});
  queued.trackInFlightWrite(ack, ref.path);
  queued.trackQueuedWrite(ack);
  expect((await sdk.getDocFromCache(ref)).data()).toEqual({ note: id });
}

async function readsFromCache(uid: string, id: string): Promise<boolean> {
  const { sdk, firebase } = services;
  return sdk.getDocFromCache(sdk.doc(firebase.getFirebaseFirestore()!, 'users', uid, 'expenses', id))
    .then(snap => snap.exists(), () => false);
}

beforeEach(async () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
    key: (index: number) => [...values.keys()][index] ?? null,
    get length() { return values.size; },
  };
  const events = { addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn() };
  vi.stubGlobal('localStorage', storage);
  const location = { search: '', pathname: '/', hash: '' };
  const history = { state: null, replaceState: vi.fn() };
  vi.stubGlobal('window', { ...events, localStorage: storage, indexedDB, location, history });
  vi.stubGlobal('document', { ...events, visibilityState: 'visible' });
  // Lets the SDK's Node build use the stubbed window, and with it IndexedDB.
  vi.stubEnv('USE_MOCK_PERSISTENCE', 'YES');
  vi.stubEnv('VITE_FIREBASE_API_KEY', 'fake');
  vi.stubEnv('VITE_FIREBASE_AUTH_DOMAIN', 'fake.invalid');
  vi.stubEnv('VITE_FIREBASE_PROJECT_ID', `demo-handover-${Math.random().toString(36).slice(2)}`);
  vi.stubEnv('VITE_FIREBASE_USE_EMULATORS', 'true');
  vi.stubEnv('VITE_FIRESTORE_EMULATOR_HOST', '127.0.0.1:1');
  consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await openPage();
}, 60_000);

/** A fresh page load: new app modules over whatever IndexedDB already holds. */
async function openPage(): Promise<void> {
  credentialListeners = [];
  services = await load();
  const app = services.firebase.getFirebaseApp()! as unknown as {
    container: { addOrOverwriteComponent: (component: unknown) => void };
  };
  const { Component } = await import('@firebase/component');
  app.container.addOrOverwriteComponent(new Component('auth-internal' as never, () => ({
    getUid: () => currentUid,
    getToken: async () => currentUid && { accessToken: 'token' },
    addAuthTokenListener: (listener: (token: string | null) => void) => {
      credentialListeners.push(listener);
      // Asynchronous like the real one: Firestore waits forever for a token reported early.
      void Promise.resolve().then(() => listener(currentUid && 'token'));
    },
    removeAuthTokenListener: () => {},
  }) as never, 'PRIVATE' as never));
  await services.firebase.prepareFirebaseFirestore();
}

async function closePage(): Promise<void> {
  const active = services.firebase.getFirebaseFirestore();
  services.queued.resetQueuedWritesForTests();
  if (active) await services.sdk.terminate(active);
  const { deleteApp } = await import('firebase/app');
  await deleteApp(services.firebase.getFirebaseApp()!);
}

afterEach(async () => {
  await closePage();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const warnings = () => consoleWarn.mock.calls.flat().join(' ');

describe('an unsent write of the previous account', () => {
  it('does not keep the next account from signing out', async () => {
    switchTo('a');
    await queueWrite('a-unsent');
    await expect(services.authService.signOut()).rejects.toThrow('pending_sign_out_writes');
    switchTo(null);
    switchTo('b');
    await expect(services.authService.signOut()).resolves.toBeUndefined();
    // A's write lives only in this tab's memory: closing it must still ask.
    expect(services.queued.hasQueuedWrites()).toBe(true);
  });

  it('on a trusted device, stays on disk while the next account gets its own Firestore', async () => {
    switchTo('a');
    trustDevice('a');
    await queueWrite('a-unsent');
    expect(services.firebase.isFirestoreCachePersistent()).toBe(true);
    expect(warnings()).not.toContain('Falling back to memory cache');
    const first = services.firebase.getFirebaseFirestore();
    switchTo(null);
    switchTo('b');
    await services.firebase.completeFirestoreHandover();

    const second = services.firebase.getFirebaseFirestore();
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);
    expect(services.firebase.isFirestoreCachePersistent()).toBe(false);
    expect(await readsFromCache('a', 'a-unsent')).toBe(false);
    expect(services.queued.hasQueuedWrites()).toBe(false);
    expect(services.firebase.hasRetainedFirestoreStorage()).toBe(true);

    // B works normally, including the guard for its own unsent writes.
    await queueWrite('b-unsent');
    await expect(services.authService.signOut()).rejects.toThrow('pending_sign_out_writes');

    // A signs in here again later: the write is back, still waiting for the server.
    await closePage();
    await openPage();
    switchTo('a');
    trustDevice('a');
    expect(await readsFromCache('a', 'a-unsent')).toBe(true);
  });

  it('is never dropped when the trusted-device cache fell back to memory', async () => {
    switchTo('a');
    trustDevice('a');
    const open = vi.spyOn(indexedDB, 'open').mockImplementation(() => {
      throw new DOMException('blocked', 'InvalidStateError');
    });
    await queueWrite('a-unsent');
    expect(warnings()).toContain('Falling back to memory cache');
    open.mockRestore();
    switchTo(null);
    switchTo('b');
    await services.firebase.completeFirestoreHandover();
    expect(services.queued.hasQueuedWrites()).toBe(true);
    expect(services.firebase.getFirebaseFirestore()).toBeNull();

    switchTo(null);
    switchTo('a');
    expect(await readsFromCache('a', 'a-unsent')).toBe(true);
  });

  it.each([
    ['another entry', 'a-older'],
    ['the same entry', 'a-unsent'],
  ])('is not mistaken for an older write of %s that is already on disk', async (_, olderId) => {
    switchTo('a');
    trustDevice('a');
    await queueWrite(olderId);
    await closePage();

    // The next page load cannot open the database, so its write exists only in memory.
    await openPage();
    switchTo('a');
    const open = vi.spyOn(indexedDB, 'open').mockImplementation(() => {
      throw new DOMException('blocked', 'InvalidStateError');
    });
    await queueWrite('a-unsent');
    expect(warnings()).toContain('Falling back to memory cache');
    open.mockRestore();
    switchTo(null);
    switchTo('b');
    await services.firebase.completeFirestoreHandover();
    expect(services.queued.hasQueuedWrites()).toBe(true);
    expect(services.firebase.getFirebaseFirestore()).toBeNull();

    switchTo(null);
    switchTo('a');
    expect(await readsFromCache('a', 'a-unsent')).toBe(true);
  });

  it('is handed over when older writes and several edits of one entry are on disk', async () => {
    switchTo('a');
    trustDevice('a');
    await queueWrite('a-older');
    await closePage();
    await openPage();
    switchTo('a');
    await queueWrite('a-unsent');
    await queueWrite('a-unsent');
    await queueWrite('a-second');
    switchTo(null);
    switchTo('b');
    await services.firebase.completeFirestoreHandover();
    expect(services.queued.hasQueuedWrites()).toBe(false);
    expect(services.firebase.getFirebaseFirestore()).not.toBeNull();
  });
});
