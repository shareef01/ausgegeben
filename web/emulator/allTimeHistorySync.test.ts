import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { collection, deleteDoc, disableNetwork, doc, enableNetwork, getDocsFromServer, setDoc, updateDoc, waitForPendingWrites, writeBatch } from 'firebase/firestore';
import { enforcedFirestore, recreateEnforcedFirestore, resetEnforcedHarness, rulesEnv, startEnforcedHarness, stopEnforcedHarness, TEST_UID } from './enforcedHarness';
import { allTimeHistoryStore as history, createMemoryHistoryPersistence, resetHistorySessionsForTests, setHistoryPersistenceForTests } from '@/services/allTimeHistoryStore';
import { useAuthStore } from '@/services/authStore';
import { executeReplace, rollbackReplace } from '@/services/backupReplace';
import { BACKUP_FORMAT_IDENTIFIER } from '@/services/backupFormat';
import { getRestoreOperation } from '@/services/restoreOperation';
import { expenseRepository } from '@/repositories/expenseRepository';
import type { Expense } from '@/models/types';
import type { Firestore } from 'firebase/firestore';

vi.mock('@/services/firebase', async importOriginal => ({
  ...await importOriginal<typeof import('@/services/firebase')>(),
  getFirebaseFirestore: () => enforcedFirestore(),
}));
const now = Date.now();
const row = (amount: number, updatedAt: number) => ({
  amount, updatedAt, dateMillis: now, categoryId: 'cat', note: '', transactionType: 'expense',
});
const expenses = (db: Firestore) => collection(db, 'users', TEST_UID, 'expenses');
const info = (rows: { id: string; amount: number }[]) => ({
  ids: rows.map(r => r.id).sort(), cents: rows.reduce((total, r) => total + Math.round(r.amount * 100), 0),
});
const serverInfo = async (db: Firestore) => info((await getDocsFromServer(expenses(db))).docs
  .filter(d => d.data().deleted !== true).map(d => ({ id: d.id, amount: d.data().amount })));
let second: Firestore;
beforeAll(async () => {
  await startEnforcedHarness();
  second = rulesEnv().authenticatedContext(TEST_UID, { email_verified: true }).firestore() as unknown as Firestore;
});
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
async function hydrate() {
  let rows: Expense[] = [];
  let ready = false;
  const unsubscribe = history.subscribe(TEST_UID, (items, error, incomplete, status) => {
    rows = items;
    ready = !error && !incomplete && status.verified;
  });
  await vi.waitFor(() => expect(ready).toBe(true));
  return { unsubscribe, rows: () => info(rows) };
}
it('AUS-02 reconciles delayed lower-revision writes, deletion and restoration', async () => {
  await setDoc(doc(expenses(second), 'edit'), row(1.23, now - 60_000));
  await disableNetwork(second);
  const queued = [
    setDoc(doc(expenses(second), 'older'), row(2.34, now - 30_000)),
    updateDoc(doc(expenses(second), 'edit'), { amount: 3.45, updatedAt: now - 20_000 }),
  ];
  await setDoc(doc(expenses(enforcedFirestore()), 'fast'), row(4.56, now + 60_000));
  const live = await hydrate();
  await enableNetwork(second);
  await Promise.all(queued);
  await waitForPendingWrites(second);
  const authoritative = await serverInfo(second);
  expect(authoritative).toEqual({ ids: ['edit', 'fast', 'older'], cents: 1035 });
  await vi.waitFor(() => expect(live.rows()).toEqual(authoritative));
  live.unsubscribe();
  const warm = await hydrate();
  expect(warm.rows()).toEqual(authoritative);
  warm.unsubscribe();
  resetHistorySessionsForTests();
  const reloaded = await hydrate();
  expect(reloaded.rows()).toEqual(authoritative);
  await expenseRepository.deleteExpense('edit');
  await vi.waitFor(() => expect(reloaded.rows()).toEqual({ ids: ['fast', 'older'], cents: 690 }));
  expect(await serverInfo(second)).toEqual({ ids: ['fast', 'older'], cents: 690 });
  // An ordinary rules-accepted restore with a monotonic revision still below the
  // maximum from the fast client is not included in the live expense delta.
  await updateDoc(doc(expenses(second), 'edit'), { deleted: false, updatedAt: now - 10_000 });
  await setDoc(doc(expenses(second), 'marker'), row(0.01, now + 60_001));
  await vi.waitFor(() => expect(reloaded.rows()).toEqual({ ids: ['edit', 'fast', 'marker', 'older'], cents: 1036 }));
  expect(await serverInfo(second)).toEqual({ ids: ['edit', 'fast', 'marker', 'older'], cents: 1036 });
  reloaded.unsubscribe();
});
it('AUS-03 serves warm preview and server-verifies shared consumers after reattach', async () => {
  await setDoc(doc(expenses(second), 'original'), row(12.34, now));
  const live = await hydrate();
  live.unsubscribe();
  expect(history.getCompleteCorpus(TEST_UID)).toBeNull();
  await setDoc(doc(expenses(second), 'new'), row(5.67, now + 1));
  const expected = { ids: ['new', 'original'], cents: 1801 };
  expect(await serverInfo(second)).toEqual(expected);
  const initial: { cents: number; verified: boolean }[] = [];
  const first = history.subscribe(TEST_UID, (items, _error, _incomplete, status) => {
    initial.push({ cents: info(items).cents, verified: status.verified });
  });
  const shared = await hydrate();
  expect(initial[0]).toEqual({ cents: 1234, verified: false });
  expect(shared.rows()).toEqual(expected);
  expect(info((await expenseRepository.getAllExpensesCapped()).items)).toEqual(expected);
  first();
  shared.unsubscribe();
});
it('AUS-02 recovers an insertion behind a persisted backfill cursor', async () => {
  await setDoc(doc(expenses(second), 'm'), row(1.23, now + 60_000));
  await setDoc(doc(expenses(second), 'z'), row(4.56, now + 30_000));
  let interrupted = false;
  const stop = history.subscribe(TEST_UID, (_rows, error) => { interrupted = error; }, {
    pageSize: 1,
    beforeBackfillPage: (_cursor, index) => {
      if (index === 1) throw new Error('test interruption');
    },
  });
  await vi.waitFor(() => expect(interrupted).toBe(true));
  stop();
  await setDoc(doc(expenses(second), 'a'), row(2.34, now));
  resetHistorySessionsForTests();
  const resumed = await hydrate();
  expect(resumed.rows()).toEqual({ ids: ['a', 'm', 'z'], cents: 813 });
  expect(await serverInfo(second)).toEqual({ ids: ['a', 'm', 'z'], cents: 813 });
  resumed.unsubscribe();
});


it('observes mixed rows and equal revisions, and never verifies pending local writes', async () => {
  const { updatedAt: _updatedAt, ...legacy } = row(1.11, now);
  const batch = writeBatch(second);
  batch.set(doc(expenses(second), 'legacy'), legacy);
  batch.set(doc(expenses(second), 'equal-a'), row(2.22, now));
  await batch.commit();
  const local = enforcedFirestore();
  const ready = await hydrate();
  await setDoc(doc(expenses(second), 'equal-b'), row(3.33, now));
  const authoritative = await serverInfo(second);
  await vi.waitFor(() => expect(ready.rows()).toEqual(authoritative));
  let pending = false;
  let incorrectlyVerified = false;
  const observe = history.subscribe(TEST_UID, (_items, _error, _incomplete, status) => {
    if (status.hasPendingWrites) {
      pending = true;
      incorrectlyVerified ||= status.verified;
    }
  });
  await disableNetwork(local);
  const writes = [
    setDoc(doc(expenses(local), 'offline-a'), row(4.44, now - 60_000)),
    updateDoc(doc(expenses(local), 'equal-a'), { amount: 5.55 }),
  ];
  try {
    await vi.waitFor(() => expect(pending).toBe(true));
    await vi.waitFor(() => expect(ready.rows().ids).toContain('offline-a'));
  } finally {
    await enableNetwork(local);
    await Promise.all(writes);
  }
  expect(incorrectlyVerified).toBe(false);
  const after = await serverInfo(second);
  expect(after).toEqual({ ids: ['equal-a', 'equal-b', 'legacy', 'offline-a'], cents: 1443 });
  await vi.waitFor(() => expect(ready.rows()).toEqual(after));
  observe();
  ready.unsubscribe();
});

it('does not advance a durable cursor beyond a page whose transaction failed', async () => {
  for (const [id, amount] of [['a', 1], ['m', 2], ['z', 3]] as const) {
    await setDoc(doc(expenses(second), id), row(amount, now));
  }
  const memory = createMemoryHistoryPersistence();
  const saves = vi.fn()
    .mockImplementationOnce(memory.savePage)
    .mockResolvedValueOnce(false)
    .mockImplementation(memory.savePage);
  setHistoryPersistenceForTests({ ...memory, savePage: saves });
  let verified = false;
  const stop = history.subscribe(TEST_UID, (_rows, _error, _incomplete, status) => {
    verified = status.verified;
  }, { pageSize: 1 });
  await vi.waitFor(() => expect(verified).toBe(true));
  expect(saves).toHaveBeenCalledTimes(2);
  expect((await memory.load(TEST_UID)).meta?.backfillAfterId).toBe('a');
  stop();
  resetHistorySessionsForTests();
  const restarted = await hydrate();
  expect(restarted.rows()).toEqual(await serverInfo(second));
  restarted.unsubscribe();
});

it('discards an old account hydration that finishes after the auth epoch changes', async () => {
  const account = useAuthStore.getState().user!;
  const memory = createMemoryHistoryPersistence();
  await memory.savePage(TEST_UID, {
    uid: TEST_UID, recoveryGeneration: '', backfillAfterId: null, backfillComplete: true, watermarkUpdatedAt: now,
  }, [{ ...row(1.23, now), id: 'old-cache', transactionType: 'expense' }], []);
  let finishLoad!: () => void;
  let entered = false;
  const gate = new Promise<void>(resolve => { finishLoad = resolve; });
  setHistoryPersistenceForTests({
    ...memory,
    async load(uid) {
      entered = true;
      await gate;
      return memory.load(uid);
    },
  });
  const listener = vi.fn();
  const unsubscribe = history.subscribe(TEST_UID, listener);
  await vi.waitFor(() => expect(entered).toBe(true));
  try {
    useAuthStore.setState({ user: { ...account, uid: 'different-account' } });
    finishLoad();
    await new Promise(resolve => setImmediate(resolve));
    expect(listener).not.toHaveBeenCalled();
    expect(history.getCompleteCorpus(TEST_UID)).toBeNull();
  } finally {
    useAuthStore.setState({ user: account });
    unsubscribe();
  }
});

it('drops verification during Replace and reconciles the terminal rollback generation', async () => {
  await setDoc(doc(expenses(second), 'original'), row(1.23, now));
  let rows: Expense[] = [];
  let verified = false;
  const unsubscribe = history.subscribe(TEST_UID, (items, _error, _incomplete, status) => {
    rows = items;
    verified = status.verified;
  });
  try {
    await vi.waitFor(() => expect(verified).toBe(true));
    await expect(executeReplace({
      format: BACKUP_FORMAT_IDENTIFIER,
      schemaVersion: 1,
      appVersion: '2.4.2',
      exportedAt: new Date().toISOString(),
      preferences: { currency: 'EUR', monthlyBudget: null },
      categories: [{ id: 'cat', name: 'Synthetic', iconName: 'restaurant', colorInt: -1,
        transactionType: 'expense', sortOrder: 0 }],
      expenses: [{ ...row(4.56, now), id: 'replacement', transactionType: 'expense' }],
    }, TEST_UID, { failDuringVerification: true })).rejects.toThrow();
    await vi.waitFor(() => expect(verified).toBe(false));
    const operation = await getRestoreOperation(TEST_UID);
    expect(operation).toBeTruthy();
    await rollbackReplace(operation!, TEST_UID);
    const authoritative = await serverInfo(second);
    expect(authoritative).toEqual({ ids: ['original'], cents: 123 });
    await vi.waitFor(() => {
      expect(verified).toBe(true);
      expect(info(rows)).toEqual(authoritative);
    });
  } finally {
    unsubscribe();
  }
});

it('crosses 499, 500, 501 and 502 documents in both directions without verifying a capped target', async () => {
  await rulesEnv().withSecurityRulesDisabled(async context => {
    const db = context.firestore() as unknown as Firestore;
    const batch = writeBatch(db);
    for (let i = 0; i < 499; i++) {
      const entry = row(1, now);
      const payload = i % 2 === 0 ? entry : {
        amount: entry.amount, categoryId: entry.categoryId, dateMillis: entry.dateMillis,
        note: entry.note, transactionType: entry.transactionType,
      };
      batch.set(doc(expenses(db), `seed-${String(i).padStart(3, '0')}`), payload);
    }
    await batch.commit();
  });
  const snapshots: { rows: Expense[]; verified: boolean }[] = [];
  const stop = history.subscribe(TEST_UID, (rows, _error, _incomplete, status) => {
    snapshots.push({ rows, verified: status.verified });
  });
  const expectLedger = async (documents: number, cents: number, verified: boolean) => {
    const server = await getDocsFromServer(expenses(second));
    expect(server.size).toBe(documents);
    const authoritative = info(server.docs.filter(item => item.data().deleted !== true)
      .map(item => ({ id: item.id, amount: item.data().amount })));
    expect(authoritative.cents).toBe(cents);
    await vi.waitFor(() => {
      const view = snapshots.at(-1)!;
      expect(view.verified).toBe(verified);
      expect(info(view.rows)).toEqual(authoritative);
    }, { timeout: 5000 });
  };
  try {
    await expectLedger(499, 49_900, true);
    for (const [index, id] of ['a-add', 'b-add', 'c-add'].entries()) {
      await setDoc(doc(expenses(second), id), row(2, now));
      await expectLedger(500 + index, 50_100 + index * 200, index === 0);
    }
    await updateDoc(doc(expenses(second), 'a-add'), { amount: 3 });
    await expectLedger(502, 50_600, false);
    await expenseRepository.deleteExpense('a-add');
    await expectLedger(502, 50_300, false); // A tombstone still uses a slot in the bounded query.
    await deleteDoc(doc(expenses(second), 'a-add'));
    await expectLedger(501, 50_300, false);
    await expenseRepository.deleteExpense('b-add');
    await expectLedger(501, 50_100, false);
    await deleteDoc(doc(expenses(second), 'b-add'));
    await expectLedger(500, 50_100, true);
    await expenseRepository.deleteExpense('c-add');
    await deleteDoc(doc(expenses(second), 'c-add'));
    await expectLedger(499, 49_900, true);
  } finally {
    stop();
  }
});

it('rejects offline exports even when active history contains the full ledger', async () => {
  await recreateEnforcedFirestore();
  await setDoc(doc(expenses(second), 'server-row'), row(12.34, now));
  const live = await hydrate();
  const local = enforcedFirestore();
  await disableNetwork(local);
  try {
    await expect(expenseRepository.getAllExpensesCapped()).rejects.toThrow();
    await expect(expenseRepository.getAllExpensesForBackup()).rejects.toThrow();
  } finally {
    await enableNetwork(local);
    live.unsubscribe();
  }
  expect(info((await expenseRepository.getAllExpensesCapped()).items))
    .toEqual({ ids: ['server-row'], cents: 1234 });
  expect(info(await expenseRepository.getAllExpensesForBackup()))
    .toEqual({ ids: ['server-row'], cents: 1234 });
});
