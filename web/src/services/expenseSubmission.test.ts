import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type * as Sdk from 'firebase/firestore';

const { getDocFromServer } = vi.hoisted(() => ({ getDocFromServer: vi.fn() }));
vi.mock('firebase/firestore', async (original) => ({
  ...(await original<typeof Sdk>()), getDocFromServer, doc: () => ({}), waitForPendingWrites: async () => {},
}));
vi.mock('@/services/firebase', async (original) => ({
  ...(await original<typeof import('@/services/firebase')>()),
  isFirestoreCachePersistent: () => true,
  getFirebaseFirestore: () => ({}),
}));

const { expenseRepository } = await import('@/repositories/expenseRepository');
const { watchUnsavedExpenses, writeExpense } = await import('./expenseSubmission');
const journal = await import('./expenseSubmissionJournal');
const { hasUnsavedExpenses, refreshUnsavedExpenses, resolveUnsavedExpense, useUnsavedExpensesStore } = await import('./unsavedExpenses');

const payload = { amount: 42.5, dateMillis: 1_700_000_000_000, categoryId: 'food', note: 'lunch', transactionType: 'expense' as const };
const items = () => useUnsavedExpensesStore.getState().items;

/** Makes the repository report the write as queued; returns the server's late answer. */
function queueNextInsert() {
  let answer!: { accept: () => void; refuse: () => void };
  const ack = new Promise<void>((accept, reject) => {
    answer = { accept, refuse: () => reject(new Error('permission-denied')) };
  });
  const insert = vi.spyOn(expenseRepository, 'insertExpense').mockImplementationOnce(async (_expense, _key, _uid, onQueued) => {
    onQueued?.(ack);
    return 'row';
  });
  return { ...answer, insert };
}

describe('writeExpense on a trusted device', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    await journal.clearAllExpenseSubmissionJournalForTests();
    useUnsavedExpensesStore.setState({ items: [] });
  });

  it('keeps a queued transaction until the server accepts it', async () => {
    const complete = vi.spyOn(journal, 'completeExpenseSubmission');
    const { accept } = queueNextInsert();
    await writeExpense({ uid: 'alice', payload });
    expect(complete).not.toHaveBeenCalled();
    accept();
    await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce());
    expect(items()).toEqual([]);
  });

  it('offers a refused transaction again, and a retry keeps its identity', async () => {
    const first = queueNextInsert();
    await writeExpense({ uid: 'alice', payload });
    first.refuse();
    await vi.waitFor(() => expect(items()).toMatchObject([{ uid: 'alice', stored: true, content: payload }]));
    expect(await hasUnsavedExpenses('alice')).toBe(true);
    const [unsaved] = items();

    // Offline again: waiting is not refused, but a second refusal lists the corrected values.
    const second = queueNextInsert();
    await writeExpense({ uid: 'alice', payload: { ...payload, categoryId: 'travel' }, unsaved });
    expect(items()).toEqual([]);
    expect(await hasUnsavedExpenses('alice')).toBe(false);
    second.refuse();
    await vi.waitFor(() => expect(items()).toHaveLength(1));
    expect(items()[0]).toMatchObject({ operationId: unsaved.operationId, content: { categoryId: 'travel' } });

    const insert = vi.spyOn(expenseRepository, 'insertExpense').mockResolvedValueOnce('row');
    await writeExpense({ uid: 'alice', payload, unsaved: items()[0] });
    expect(insert).toHaveBeenLastCalledWith(payload, unsaved.operationId, 'alice', expect.any(Function));
    expect(items()).toEqual([]);
    await refreshUnsavedExpenses('alice');
    expect(items()).toEqual([]);
  });

  it('keeps the entry listed when a retry fails', async () => {
    const { refuse } = queueNextInsert();
    await writeExpense({ uid: 'alice', payload });
    refuse();
    await vi.waitFor(() => expect(items()).toHaveLength(1));
    vi.spyOn(expenseRepository, 'insertExpense').mockRejectedValueOnce(new Error('permission-denied'));
    await expect(writeExpense({ uid: 'alice', payload, unsaved: items()[0] })).rejects.toThrow('permission-denied');
    await refreshUnsavedExpenses('alice');
    expect(items()).toHaveLength(1);
    await resolveUnsavedExpense(items()[0]);
    expect(await hasUnsavedExpenses('alice')).toBe(false);
  });
});

// The SDK lays unsent local writes over a server read. Trusting that would clear the journal
// entry of a row the server has never seen.
it('does not count a row that is still queued here as being on the server', async () => {
  getDocFromServer.mockResolvedValueOnce({ exists: () => true, metadata: { hasPendingWrites: true } });
  expect(await expenseRepository.expenseExistsForOperation('alice', 'op')).toBeNull();
  getDocFromServer.mockResolvedValueOnce({ exists: () => true, metadata: { hasPendingWrites: false } });
  expect(await expenseRepository.expenseExistsForOperation('alice', 'op')).not.toBeNull();
});

it('looks twice before it calls a transaction refused', async () => {
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
  onTestFinished(() => { vi.unstubAllGlobals(); });
  getDocFromServer.mockReset();
  await journal.clearAllExpenseSubmissionJournalForTests();
  useUnsavedExpensesStore.setState({ items: [] });
  const answer = (exists: boolean) => ({ exists: () => exists, metadata: { hasPendingWrites: false } });
  const later = await journal.beginExpenseSubmission('alice', payload);
  getDocFromServer.mockResolvedValueOnce(answer(false)).mockResolvedValueOnce(answer(true));
  let stop = watchUnsavedExpenses('alice');
  await vi.waitFor(() => {
    expect(getDocFromServer).toHaveBeenCalledTimes(2);
  }, 5_000);
  expect(items()).toEqual([]);
  stop();

  await journal.completeExpenseSubmission(later);
  const { operationId } = await journal.beginExpenseSubmission('alice', payload);
  getDocFromServer.mockResolvedValue(answer(false));
  stop = watchUnsavedExpenses('alice');
  await vi.waitFor(() => expect(items()).toMatchObject([{ operationId }]), 5_000);
  stop();
});
