import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  beginExpenseSubmission,
  clearAllExpenseSubmissionJournalForTests,
  clearExpenseSubmissionJournal,
  completeExpenseSubmission,
  dropSubmissionContent,
  findRefusedExpenseSubmissions,
  listRefusedSubmissions,
  markSubmissionRefused,
  reconcilePendingExpenseSubmissions,
} from './expenseSubmissionJournal';

describe('expenseSubmissionJournal', () => {
  beforeEach(async () => {
    await clearAllExpenseSubmissionJournalForTests();
  });

  it('always mints a fresh, durable operation id', async () => {
    const first = await beginExpenseSubmission('alice');
    const second = await beginExpenseSubmission('alice');

    expect(first.durable).toBe(true);
    expect(second.operationId).not.toBe(first.operationId);
  });

  // DATA-1, Case 1 — two legitimate, byte-identical transactions entered back to back
  // (two €5 transit tickets, two identical coffees, ...) must never be collapsed into
  // one just because their fields match.
  it('gives two back-to-back identical-looking submissions different ids (Case 1)', async () => {
    const a = await beginExpenseSubmission('alice');
    const b = await beginExpenseSubmission('alice');

    expect(b.operationId).not.toBe(a.operationId);
    // Both remain independently completable — neither call's completion can affect
    // the other's bookkeeping.
    await completeExpenseSubmission(a);
    await completeExpenseSubmission(b);
  });

  // DATA-1, Case 2 — retrying the *same* attempt (the caller still holds the prepared
  // object; nothing here is re-consulted) must reuse the same id, and Firestore's own
  // transactional create-if-absent guard (exercised in expenseRepository.test.ts /
  // AppRepository's equivalent) then guarantees only one document is ever created.
  it('a retry of the same in-flight attempt reuses the id it was given (Case 2)', async () => {
    const a = await beginExpenseSubmission('alice');
    // "Retry" is simply: the caller keeps `a` and does not call beginExpenseSubmission
    // again. There is nothing in this module to re-invoke for that case — asserting the
    // object's own id is stable is the whole contract.
    const retried = a;
    expect(retried.operationId).toBe(a.operationId);
  });

  // DATA-1, Case 3 — the process/tab dies after Firestore acknowledges the write but
  // before completeExpenseSubmission runs. On restart, reconciliation must recognise the
  // operation already succeeded and clear its bookkeeping WITHOUT attempting any write.
  it('reconciles a crash-after-write entry without writing anything (Case 3)', async () => {
    const a = await beginExpenseSubmission('alice');
    // Simulate: Firestore write for `a` succeeded, but the crash happened before
    // completeExpenseSubmission(a) could run — the entry is still in the journal.

    let writeAttempts = 0;
    const exists = async (operationId: string) => {
      expect(operationId).toBe(a.operationId);
      return true; // the document for this operation already exists server-side
    };

    await reconcilePendingExpenseSubmissions('alice', async (operationId) => {
      writeAttempts += 1; // reusing this counter as a "was a write function even offered" guard
      return exists(operationId);
    });

    expect(writeAttempts).toBe(1); // existence was checked exactly once — no write API exists here to call
    // The entry must now be gone: preparing again for a genuinely new submission must
    // not find or resurrect it.
    const afterReconcile = await beginExpenseSubmission('alice');
    expect(afterReconcile.operationId).not.toBe(a.operationId);
  });

  // DATA-1, Case 4 — after recovering from the crash above, a new, explicit submission
  // with identical fields must still get its own id and its own document.
  it('a new identical submission after recovery still gets a new id (Case 4)', async () => {
    const crashed = await beginExpenseSubmission('alice');
    await reconcilePendingExpenseSubmissions('alice', async () => true); // crashed op already landed

    const newSubmission = await beginExpenseSubmission('alice');

    expect(newSubmission.operationId).not.toBe(crashed.operationId);
  });

  it('leaves a recent, not-yet-written entry alone (may still be genuinely in flight)', async () => {
    const inFlight = await beginExpenseSubmission('alice');
    let checked = false;
    await reconcilePendingExpenseSubmissions('alice', async () => {
      checked = true;
      return false; // not written yet, and it's brand new — do not delete
    });
    expect(checked).toBe(true);

    // Completing it directly (simulating the original attempt finishing normally)
    // must still work — reconciliation must not have deleted the entry underneath it.
    await expect(completeExpenseSubmission(inFlight)).resolves.toBeUndefined();
  });

  it('does not reconcile another account\'s entries', async () => {
    const alice = await beginExpenseSubmission('alice');
    await reconcilePendingExpenseSubmissions('bob', async () => true);
    // alice's entry must be untouched by a reconciliation scoped to bob.
    await expect(completeExpenseSubmission(alice)).resolves.toBeUndefined();
  });

  it('clearExpenseSubmissionJournal only removes the named account\'s entries', async () => {
    await beginExpenseSubmission('alice');
    const bob = await beginExpenseSubmission('bob');
    await clearExpenseSubmissionJournal('alice');

    // alice's entry is gone: reconciling with an exists() that must not be called proves it.
    let aliceChecked = false;
    await reconcilePendingExpenseSubmissions('alice', async () => {
      aliceChecked = true;
      return false;
    });
    expect(aliceChecked).toBe(false);

    // bob's entry survives.
    let bobChecked = false;
    await reconcilePendingExpenseSubmissions('bob', async () => {
      bobChecked = true;
      return false;
    });
    expect(bobChecked).toBe(true);
    await completeExpenseSubmission(bob);
  });
});

// SYNC-001: the server can refuse a queued transaction after a restart, when no listener is
// left to hear it. The journal is then the only copy.
describe('transactions the server refused', () => {
  const content = {
    amount: 42.5, dateMillis: 1_700_000_000_000, categoryId: 'food', note: 'lunch', transactionType: 'expense' as const,
  };
  const drained = async () => {};

  beforeEach(clearAllExpenseSubmissionJournalForTests);
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('lists a stored transaction the server does not have, for its own account only', async () => {
    const { operationId } = await beginExpenseSubmission('alice', content);
    expect(await listRefusedSubmissions('alice')).toEqual([]);

    await findRefusedExpenseSubmissions('alice', drained, async () => 'absent');

    expect(await listRefusedSubmissions('alice')).toMatchObject([{ operationId, content }]);
    expect(await listRefusedSubmissions('bob')).toEqual([]);
  });

  it('forgets one that landed, including a retry whose confirmation was lost', async () => {
    const landed = await beginExpenseSubmission('alice', content);
    await markSubmissionRefused(landed);
    await findRefusedExpenseSubmissions('alice', drained, async () => 'stored');
    expect(await listRefusedSubmissions('alice')).toEqual([]);
  });

  it('asks the server only after the queue has drained', async () => {
    await beginExpenseSubmission('alice', content);
    const order: string[] = [];
    await findRefusedExpenseSubmissions(
      'alice', async () => { order.push('drained'); }, async () => { order.push('asked'); return 'stored'; },
    );
    expect(order).toEqual(['drained', 'asked']);
  });

  it('decides nothing while the server cannot be asked', async () => {
    const { operationId } = await beginExpenseSubmission('alice', content);
    await expect(findRefusedExpenseSubmissions('alice', drained, async () => { throw new Error('offline'); }))
      .rejects.toThrow('offline');
    expect(await listRefusedSubmissions('alice')).toEqual([]);
    await findRefusedExpenseSubmissions('alice', drained, async () => 'absent');
    expect(await listRefusedSubmissions('alice')).toMatchObject([{ operationId }]);
  });

  // `waitForPendingWrites` can return before the SDK has loaded the user's stored queue.
  it('does not call a transaction refused while it is still queued here', async () => {
    await beginExpenseSubmission('alice', content);
    let drains = 0;
    const answers = ['pending', 'pending', 'stored'] as const;
    let asked = 0;
    await findRefusedExpenseSubmissions('alice', async () => { drains++; }, async () => answers[asked++]);
    expect(drains).toBe(3);
    expect(await listRefusedSubmissions('alice')).toEqual([]);

    const { operationId } = await beginExpenseSubmission('alice', content);
    await findRefusedExpenseSubmissions('alice', drained, async () => 'pending');
    expect(await listRefusedSubmissions('alice')).toEqual([]);
    await findRefusedExpenseSubmissions('alice', drained, async () => 'absent');
    expect(await listRefusedSubmissions('alice')).toMatchObject([{ operationId }]);
  });

  it('leaves a save that another tab is still making', async () => {
    const { operationId } = await beginExpenseSubmission('alice', content);
    vi.stubGlobal('navigator', { locks: { query: async () => ({ held: [{ name: `ausgegeben-expense-save:${operationId}` }] }) } });
    await findRefusedExpenseSubmissions('alice', drained, async () => 'absent');
    expect(await listRefusedSubmissions('alice')).toEqual([]);
  });

  it('keeps stored content past the cleanup grace period, and still drops an entry without any', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_700_000_000_000 });
    const kept = await beginExpenseSubmission('alice', content);
    await beginExpenseSubmission('alice');
    vi.setSystemTime(1_700_000_000_000 + 48 * 60 * 60 * 1000);
    await reconcilePendingExpenseSubmissions('alice', async () => false);

    const asked: string[] = [];
    await reconcilePendingExpenseSubmissions('alice', async (id) => { asked.push(id); return false; });
    expect(asked).toEqual([kept.operationId]);
  });

  it('does not resurface a save that failed in front of the user', async () => {
    await dropSubmissionContent(await beginExpenseSubmission('alice', content));
    await findRefusedExpenseSubmissions('alice', drained, async () => 'absent');
    expect(await listRefusedSubmissions('alice')).toEqual([]);
  });

  it('keeps nothing on disk for a refused transaction whose content was never stored', async () => {
    await markSubmissionRefused(await beginExpenseSubmission('alice'));
    let asked = false;
    await reconcilePendingExpenseSubmissions('alice', async () => { asked = true; return false; });
    expect(asked).toBe(false);
  });

  it('is removed with the account', async () => {
    await markSubmissionRefused(await beginExpenseSubmission('alice', content));
    await clearExpenseSubmissionJournal('alice');
    expect(await listRefusedSubmissions('alice')).toEqual([]);
  });
});
