import { create } from 'zustand';
import {
  completeExpenseSubmission,
  listRefusedSubmissions,
  markSubmissionRefused,
  remainingChange,
  supersedeExpenseChanges,
  type ExpenseChange,
  type PreparedExpenseSubmission,
  type RefusedSubmission,
} from '@/services/expenseSubmissionJournal';

/**
 * Transactions, edits and deletions this device reported as saved but the server refused
 * (SYNC-001).
 *
 * The SDK drops a refused write from the local view, so this list is then the only copy.
 * On a trusted device it is backed by the submission journal; otherwise it lives in this
 * tab's memory, like the write queue itself. Kept free of the Firestore SDK because
 * sign-out, part of the entry bundle, has to consult it.
 */
export interface UnsavedExpense extends RefusedSubmission {
  uid: string;
  /** False when only this tab's memory holds it. */
  stored: boolean;
}

export const useUnsavedExpensesStore = create<{ items: UnsavedExpense[] }>(() => ({ items: [] }));

let revision = 0;
function change(update: (items: UnsavedExpense[]) => UnsavedExpense[]): void {
  revision++;
  useUnsavedExpensesStore.setState(({ items }) => ({ items: update(items) }));
}

/** Changes from this tab that wait for an answer; what a later change left of them, or null. */
const waitingChanges = new Map<string, { uid: string; change: ExpenseChange | null }>();

export function awaitExpenseChange(uid: string, operationId: string, waiting: ExpenseChange): void {
  waitingChanges.set(operationId, { uid, change: waiting });
}

/** The server has answered: what is still wanted of the change, or null if it was replaced. */
export function answeredExpenseChange(operationId: string): ExpenseChange | null {
  const waiting = waitingChanges.get(operationId);
  waitingChanges.delete(operationId);
  return waiting?.change ?? null;
}

/** Take over what the journal lists for `uid`, keeping entries only this tab knows. */
export async function refreshUnsavedExpenses(uid: string): Promise<void> {
  let seen: number;
  let stored: UnsavedExpense[];
  do { // Read again if an entry was added or resolved meanwhile.
    seen = revision;
    stored = (await listRefusedSubmissions(uid)).map((entry) => ({ ...entry, uid, stored: true }));
  } while (seen !== revision);
  change((items) => [...items.filter((item) => item.uid !== uid || !item.stored), ...stored]);
}

/** The server refused a queued write while this tab was still open. */
export async function reportRefusedExpense(
  uid: string,
  prepared: PreparedExpenseSubmission,
  content: RefusedSubmission['content'],
  stored: boolean,
  changed?: ExpenseChange,
): Promise<void> {
  const { operationId } = prepared;
  // Shown before the journal is updated, so a storage failure cannot hide the loss.
  change((items) => [
    ...items.filter((item) => item.operationId !== operationId),
    { uid, operationId, createdAt: Date.now(), content, stored: stored && prepared.durable, ...(changed && { change: changed }) },
  ]);
  await markSubmissionRefused(prepared);
  await refreshUnsavedExpenses(uid);
}

/** A later change to the same transaction is saved, so earlier ones no longer need the user. */
export async function supersedeUnsavedChanges(uid: string, operationId: string, newer: ExpenseChange): Promise<void> {
  change((items) => items.flatMap((item) => {
    if (item.uid !== uid || item.operationId === operationId || !item.change) return [item];
    const left = remainingChange(item.change, newer);
    return left ? [{ ...item, change: left }] : [];
  }));
  for (const [id, waiting] of waitingChanges) {
    if (waiting.uid === uid && id !== operationId && waiting.change) waiting.change = remainingChange(waiting.change, newer);
  }
  await supersedeExpenseChanges(uid, operationId, newer);
}

/** The user saved it after all, or discarded it. */
export async function resolveUnsavedExpense({ operationId, stored }: UnsavedExpense): Promise<void> {
  if (stored) await completeExpenseSubmission({ operationId, durable: true });
  change((items) => items.filter((item) => item.operationId !== operationId));
}

export async function hasUnsavedExpenses(uid: string): Promise<boolean> {
  if (useUnsavedExpensesStore.getState().items.some((item) => item.uid === uid)) return true;
  // Unreadable storage must not trap anyone in their session.
  return listRefusedSubmissions(uid).then((entries) => entries.length > 0, () => false);
}

/** Clear the view when a session ends; a stored entry reappears when its owner returns. */
export function forgetUnsavedExpenses(uid: string): void {
  change((items) => items.filter((item) => item.uid !== uid));
}
