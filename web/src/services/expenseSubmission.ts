import { waitForPendingWrites } from 'firebase/firestore';
import type { Expense } from '@/models/types';
import { expenseRepository, type ExpenseChangeTracker } from '@/repositories/expenseRepository';
import { getFirebaseFirestore, isFirestoreCachePersistent } from '@/services/firebase';
import {
  beginExpenseChange,
  beginExpenseSubmission,
  completeExpenseSubmission,
  dropSubmissionContent,
  findRefusedExpenseSubmissions,
  whileSavingExpense,
  type ExpenseChange,
  type PreparedExpenseSubmission,
  type SubmissionContent,
} from '@/services/expenseSubmissionJournal';
import {
  answeredExpenseChange,
  awaitExpenseChange,
  refreshUnsavedExpenses,
  reportRefusedExpense,
  resolveUnsavedExpense,
  supersedeUnsavedChanges,
  type UnsavedExpense,
} from '@/services/unsavedExpenses';

const CONFIRM_ABSENT_MS = 2_000;

/**
 * Writes one expense: a new document (minting a fresh operation id), an update to
 * `expenseId`, or another attempt at an `unsaved` one the server refused (with `expenseId`
 * when that was an edit). Separate from the
 * React-only concerns (`saving`/`error` state, i18n) of the hook, so tests exercise the
 * exact write path `save()` uses, including against a real Firestore emulator.
 */
export async function writeExpense(params: {
  uid: string | undefined;
  expenseId?: string;
  payload: Omit<Expense, 'id'>;
  /** The transaction as the editor loaded it, so an edit writes only changed fields (AUS-104). */
  original?: Expense;
  unsaved?: UnsavedExpense;
}): Promise<string> {
  const { uid, expenseId, payload, original, unsaved } = params;
  if (!uid) throw new Error('Not signed in');
  if (expenseId) {
    await followChange((tracker) => (
      expenseRepository.updateExpense({ ...payload, id: expenseId }, original, tracker)
    ));
    if (unsaved) await resolveUnsavedExpense(unsaved).catch(warnJournal);
    return expenseId;
  }
  // A fresh operation id per explicit Save tap — never derived from the field
  // values — so two genuinely distinct transactions can never be collapsed into
  // one, even if every field happens to match. Persisted before Firestore is
  // called so a crash between the write landing and this journal entry being
  // cleared is reconciled (not resubmitted) on next sign-in; see ensureSeeded().
  // Retrying a refused transaction reuses its id, so it can never be recorded twice.
  const operationId = unsaved?.operationId ?? crypto.randomUUID();
  const { amount, dateMillis, categoryId, note, transactionType } = payload;
  const content: SubmissionContent = { amount, dateMillis, categoryId, note, transactionType };
  // Without Trusted Device no financial data may reach the disk (docs/privacy.md).
  const stored = isFirestoreCachePersistent();

  return whileSavingExpense(operationId, async () => {
    // A refused entry stays as it is, and visible, until this attempt has an outcome.
    const prepared = unsaved
      ? { operationId, durable: unsaved.stored }
      : await beginExpenseSubmission(uid, stored ? content : undefined, operationId);
    let ack: Promise<void> | undefined;
    let savedId: string;
    try {
      savedId = await expenseRepository.insertExpense(payload, operationId, uid, (pending) => { ack = pending; });
    } catch (error) {
      if (!unsaved) await dropSubmissionContent(prepared).catch(warnJournal);
      throw error;
    }
    try {
      if (ack) {
        // Only on this device so far: keep the entry until the server has answered.
        const waiting = unsaved
          ? await beginExpenseSubmission(uid, stored ? content : undefined, operationId)
          : prepared;
        // Waiting again, so no longer refused. Its journal entry now belongs to this attempt.
        if (unsaved) await resolveUnsavedExpense({ ...unsaved, stored: false });
        followQueuedExpense(uid, waiting, content, stored, ack);
      } else if (unsaved) {
        await resolveUnsavedExpense(unsaved);
      } else {
        await completeExpenseSubmission(prepared);
      }
    } catch (journalError) {
      // The write itself is done. Keeping the journal is safer than reporting a false
      // save failure: a retry will resolve to the same doc.
      warnJournal(journalError);
    }
    return savedId;
  });
}

/** Deletes one expense, and keeps the deletion until the server has answered. */
export function deleteSavedExpense(id: string, expectedUid?: string): Promise<Expense | null> {
  return followChange((tracker) => expenseRepository.deleteExpense(id, expectedUid, tracker));
}

/**
 * Runs an edit or deletion, keeping what it changed until the server has answered: refused
 * after a restart, it would otherwise be undone with no one left to hear of it.
 */
async function followChange<T>(write: (tracker: ExpenseChangeTracker) => Promise<T>): Promise<T> {
  const operationId = crypto.randomUUID();
  // Without Trusted Device no financial data may reach the disk (docs/privacy.md).
  const stored = isFirestoreCachePersistent();
  return whileSavingExpense(operationId, async () => {
    let begun: { uid: string; change: ExpenseChange; content: SubmissionContent } | undefined;
    let prepared: PreparedExpenseSubmission = { operationId, durable: false };
    let ack: Promise<void> | undefined;
    let result: T;
    try {
      result = await write({
        begin: async (uid, change, content) => {
          begun = { uid, change, content };
          if (stored) prepared = await beginExpenseChange(uid, operationId, change, content);
        },
        queued: (pending) => { ack = pending; },
      });
    } catch (error) {
      await completeExpenseSubmission(prepared).catch(warnJournal);
      throw error;
    }
    if (!begun) return result; // Nothing to write.
    const { uid, change, content } = begun;
    if (ack) {
      awaitExpenseChange(uid, operationId, change);
      ack.then(
        () => {
          answeredExpenseChange(operationId);
          return completeExpenseSubmission(prepared);
        },
        async () => {
          const wanted = answeredExpenseChange(operationId);
          if (wanted) await reportRefusedExpense(uid, prepared, content, stored, wanted);
        },
      ).catch(warnJournal);
    }
    try {
      await supersedeUnsavedChanges(uid, operationId, change);
      if (!ack) await completeExpenseSubmission(prepared);
    } catch (journalError) {
      warnJournal(journalError); // The write itself is done.
    }
    return result;
  });
}

function followQueuedExpense(
  uid: string,
  prepared: PreparedExpenseSubmission,
  content: SubmissionContent,
  stored: boolean,
  ack: Promise<void>,
): void {
  ack.then(
    () => completeExpenseSubmission(prepared),
    () => reportRefusedExpense(uid, prepared, content, stored),
  ).catch(warnJournal);
}

function warnJournal(error: unknown): void {
  console.warn('[expenseSubmission] could not update submission journal', error);
}

/**
 * Show `uid`'s refused transactions and changes, and look for ones an earlier page load left behind:
 * the SDK resends its stored queue without telling anyone what the server answered.
 * Returns a function that stops watching.
 */
export function watchUnsavedExpenses(uid: string): () => void {
  let stopped = false;
  let checking = false;
  const check = async () => {
    if (checking || stopped) return;
    checking = true;
    try {
      await refreshUnsavedExpenses(uid);
      const db = getFirebaseFirestore();
      // The queue belongs to the stored cache; a memory-only tab cannot tell what is in it.
      if (!db || !isFirestoreCachePersistent()) return;
      await findRefusedExpenseSubmissions(
        uid,
        () => waitForPendingWrites(db),
        async (operationId, change) => {
          const ask = () => {
            if (stopped) throw new Error('AUTH_ACCOUNT_CHANGED');
            return change
              ? expenseRepository.expenseChangeServerState(uid, change)
              : expenseRepository.expenseServerState(uid, operationId);
          };
          const state = await ask();
          if (state !== 'absent') return state;
          // Telling someone their entry was not saved needs more than one look right after
          // a page load, while the SDK is still taking over the previous page's queue.
          await new Promise((resolve) => setTimeout(resolve, CONFIRM_ABSENT_MS));
          await waitForPendingWrites(db);
          return ask();
        },
      );
    } catch (error) {
      // Offline or a changed session: entries stay in the journal for the next check.
      if (!stopped) console.warn('[expenseSubmission] could not check unsent transactions', error);
    } finally {
      checking = false;
      if (!stopped) await refreshUnsavedExpenses(uid).catch(warnJournal);
    }
  };
  const onVisible = () => { if (document.visibilityState === 'visible') void check(); };
  void check();
  window.addEventListener('online', check);
  document.addEventListener('visibilitychange', onVisible);
  return () => {
    stopped = true;
    window.removeEventListener('online', check);
    document.removeEventListener('visibilitychange', onVisible);
  };
}
