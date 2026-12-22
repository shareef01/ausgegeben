import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { collection, doc, getDocFromServer, getDocsFromServer, onSnapshot, setDoc } from 'firebase/firestore';
import { enforcedFirestore, resetEnforcedHarness, startEnforcedHarness, stopEnforcedHarness, TEST_UID } from './enforcedHarness';
import { allTimeHistoryStore as history, createMemoryHistoryPersistence, resetHistorySessionsForTests, setHistoryPersistenceForTests } from '@/services/allTimeHistoryStore';
import type { Firestore } from 'firebase/firestore';

vi.mock('@/services/firebase', async importOriginal => ({
  ...await importOriginal<typeof import('@/services/firebase')>(),
  getFirebaseFirestore: () => enforcedFirestore(),
}));
vi.mock('firebase/firestore', async importOriginal => {
  const sdk = await importOriginal<typeof import('firebase/firestore')>();
  return { ...sdk, onSnapshot: vi.fn(sdk.onSnapshot),
    getDocFromServer: vi.fn(sdk.getDocFromServer), getDocsFromServer: vi.fn(sdk.getDocsFromServer) };
});
const now = Date.now();
const row = (amount: number, updatedAt: number) => ({
  amount, updatedAt, dateMillis: now, categoryId: 'cat', note: '', transactionType: 'expense',
});
const expenses = (db: Firestore) => collection(db, 'users', TEST_UID, 'expenses');
beforeAll(startEnforcedHarness);
afterAll(async () => {
  resetHistorySessionsForTests();
  await stopEnforcedHarness();
});
beforeEach(async () => {
  resetHistorySessionsForTests();
  setHistoryPersistenceForTests(createMemoryHistoryPersistence());
  await resetEnforcedHarness();
  vi.clearAllMocks();
  await setDoc(doc(enforcedFirestore(), 'users', TEST_UID, 'categories', 'cat'), {
    name: 'Synthetic', iconName: 'restaurant', colorInt: -1, transactionType: 'expense', sortOrder: 0,
  });
});
it('AUS-05 cancels idle backfill and shares work after remount', async () => {
  await setDoc(doc(expenses(enforcedFirestore()), 'one'), row(1.23, now));
  let release!: () => void;
  let entered = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const unsubscribe = history.subscribe(TEST_UID, () => {}, {
    beforeBackfillPage: () => { entered = true; return gate; },
  });
  await vi.waitFor(() => expect(entered).toBe(true));
  unsubscribe();
  expect(onSnapshot).toHaveBeenCalledTimes(0);
  release();
  // Drain the precise boundary that used to start a page after unsubscribe.
  await new Promise(resolve => setImmediate(resolve));
  expect(onSnapshot).not.toHaveBeenCalled();
  expect(getDocsFromServer).not.toHaveBeenCalled();
  expect(getDocFromServer).toHaveBeenCalledTimes(1);

  let ready = false;
  const callback = (_rows: unknown, error: boolean, incomplete: boolean) => { ready = !error && !incomplete; };
  const first = history.subscribe(TEST_UID, callback);
  const removeSecond = history.subscribe(TEST_UID, callback);
  first();
  await vi.waitFor(() => expect(ready).toBe(true));
  expect(onSnapshot).toHaveBeenCalledTimes(2); // bounded ledger and recovery
  expect(getDocsFromServer).toHaveBeenCalledTimes(1);
  removeSecond();
});
