import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type * as Sdk from 'firebase/firestore';

const { getDocFromServer, persistent } = vi.hoisted(() => ({ getDocFromServer: vi.fn(), persistent: { value: true } }));
vi.mock('firebase/firestore', async (original) => ({
  ...(await original<typeof Sdk>()), getDocFromServer, doc: () => ({}), waitForPendingWrites: async () => {},
}));
vi.mock('@/services/firebase', async (original) => ({
  ...(await original<typeof import('@/services/firebase')>()),
  isFirestoreCachePersistent: () => persistent.value,
  getFirebaseFirestore: () => ({}),
}));

const { expenseRepository } = await import('@/repositories/expenseRepository');
const { deleteSavedExpense, watchUnsavedExpenses, writeExpense } = await import('./expenseSubmission');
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

describe('editing and deleting on this device', () => {
  const edit = (...fields: ('amount' | 'note')[]) => ({ expenseId: 'row', deleted: false, fields });

  beforeEach(async () => {
    vi.restoreAllMocks();
    await journal.clearAllExpenseSubmissionJournalForTests();
    useUnsavedExpensesStore.setState({ items: [] });
  });

  /** An edit that is queued, and the server's late answer to it. */
  async function queueEdit(content: typeof payload, ...fields: ('amount' | 'note')[]) {
    let answer!: { accept: () => void; refuse: () => void };
    const ack = new Promise<void>((accept, reject) => {
      answer = { accept, refuse: () => reject(new Error('permission-denied')) };
    });
    vi.spyOn(expenseRepository, 'updateExpense').mockImplementationOnce(async (_expense, _original, tracker) => {
      await tracker?.begin('alice', edit(...fields), content);
      tracker?.queued(ack);
    });
    await writeExpense({ uid: 'alice', expenseId: 'row', payload: content });
    return answer;
  }

  for (const trusted of [true, false]) {
    it(`lists a refused edit and drops what a newer one replaced (${trusted ? 'stored' : 'this tab only'})`, async () => {
      persistent.value = trusted;
      onTestFinished(() => { persistent.value = true; });
      const begin = vi.spyOn(journal, 'beginExpenseChange');
      const first = await queueEdit({ ...payload, note: 'one', amount: 9 }, 'note', 'amount');
      await new Promise((resolve) => setTimeout(resolve, 2)); // The list is ordered by time.
      const second = await queueEdit({ ...payload, note: 'two', amount: 9 }, 'note');
      expect(begin).toHaveBeenCalledTimes(trusted ? 2 : 0);
      expect(items()).toEqual([]);
      first.refuse();
      second.refuse();
      await vi.waitFor(() => expect(items()).toHaveLength(2));
      expect(items()).toMatchObject([
        { stored: trusted, content: { amount: 9 }, change: edit('amount') },
        { stored: trusted, content: { note: 'two' }, change: edit('note') },
      ]);

      // Saving one of them again settles that one.
      vi.spyOn(expenseRepository, 'updateExpense').mockResolvedValueOnce();
      await writeExpense({ uid: 'alice', expenseId: 'row', payload, unsaved: items()[1] });
      await refreshUnsavedExpenses('alice');
      expect(items()).toMatchObject([{ change: edit('amount') }]);

      // Deleting the transaction leaves nothing to repeat.
      vi.spyOn(expenseRepository, 'deleteExpense').mockImplementationOnce(async (_id, _uid, tracker) => {
        await tracker?.begin('alice', { expenseId: 'row', deleted: true, fields: [] }, payload);
        return null;
      });
      await deleteSavedExpense('row', 'alice');
      await refreshUnsavedExpenses('alice');
      expect(items()).toEqual([]);
    });
  }

  it('forgets an edit that is accepted, and one that fails in front of the user', async () => {
    const { accept } = await queueEdit(payload, 'note');
    accept();
    vi.spyOn(expenseRepository, 'updateExpense').mockImplementationOnce(async (_expense, _original, tracker) => {
      await tracker?.begin('alice', edit('note'), payload);
      throw new Error('permission-denied');
    });
    await expect(writeExpense({ uid: 'alice', expenseId: 'row', payload })).rejects.toThrow('permission-denied');
    const asked = vi.fn(async () => 'absent' as const);
    await vi.waitFor(async () => {
      asked.mockClear();
      await journal.findRefusedExpenseSubmissions('alice', async () => {}, asked);
      expect(asked).not.toHaveBeenCalled();
    });
  });

  it('compares the values an edit changed with the server', async () => {
    const answer = (row: object | undefined, hasPendingWrites = false) => (
      getDocFromServer.mockResolvedValueOnce({ data: () => row, metadata: { hasPendingWrites } })
    );
    const state = (deleted = false) => expenseRepository.expenseChangeServerState(
      'alice', { ...edit(...(deleted ? [] : ['note' as const])), deleted, content: payload },
    );
    getDocFromServer.mockReset();
    answer({ ...payload, amount: 99 });
    expect(await state()).toBe('stored');
    answer({ ...payload, note: 'other' });
    expect(await state()).toBe('absent');
    answer({ ...payload, deleted: true });
    expect(await state()).toBe('absent');
    answer(payload, true);
    expect(await state()).toBe('pending');
    answer(payload);
    expect(await state(true)).toBe('absent');
    answer({ ...payload, deleted: true });
    expect(await state(true)).toBe('stored');
    answer(undefined);
    expect(await state(true)).toBe('stored');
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
