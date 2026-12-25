import { afterEach, expect, it, vi } from 'vitest';
import {
  clearLocalFirestoreCache,
  FirestoreStorageRetainedError,
  hasRetainedFirestoreStorage,
} from './firebase';

afterEach(async () => {
  vi.stubGlobal('indexedDB', { databases: async () => [] });
  await clearLocalFirestoreCache();
  vi.unstubAllGlobals();
});

it('reports retained storage without opening or deleting an opaque database', async () => {
  const remove = vi.fn();
  const open = vi.fn();
  vi.stubGlobal('indexedDB', { databases: async () => [{ name: 'opaque' }], open, deleteDatabase: remove });
  await expect(clearLocalFirestoreCache()).rejects.toBeInstanceOf(FirestoreStorageRetainedError);
  expect(hasRetainedFirestoreStorage()).toBe(true);
  expect(open).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
});

it('cannot establish erasure when the browser cannot enumerate storage', async () => {
  vi.stubGlobal('indexedDB', {});
  await expect(clearLocalFirestoreCache()).rejects.toBeInstanceOf(FirestoreStorageRetainedError);
  expect(hasRetainedFirestoreStorage()).toBe(true);
});

it('reports absence when only the application-owned databases exist', async () => {
  vi.stubGlobal('indexedDB', {
    databases: async () => [{ name: 'ausgegeben-all-time-history-v1' }, { name: 'ausgegeben-operations' }],
  });
  await expect(clearLocalFirestoreCache()).resolves.toBeUndefined();
  expect(hasRetainedFirestoreStorage()).toBe(false);
});

it('ignores the Firebase Auth, App Check and heartbeat databases a memory-only session creates', async () => {
  const sdkDatabases = ['ausgegeben-operations', 'firebaseLocalStorageDb', 'firebase-app-check-database', 'firebase-heartbeat-database']
    .map(name => ({ name }));
  vi.stubGlobal('indexedDB', { databases: async () => sdkDatabases });
  await expect(clearLocalFirestoreCache()).resolves.toBeUndefined();
  expect(hasRetainedFirestoreStorage()).toBe(false);

  vi.stubGlobal('indexedDB', {
    databases: async () => [...sdkDatabases, { name: 'firestore/[DEFAULT]/demo-ausgegeben/main' }],
  });
  await expect(clearLocalFirestoreCache()).rejects.toBeInstanceOf(FirestoreStorageRetainedError);
  expect(hasRetainedFirestoreStorage()).toBe(true);
});
