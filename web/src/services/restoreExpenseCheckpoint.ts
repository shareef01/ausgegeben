import {
  collection, doc, documentId, getDocsFromServer, limit, orderBy, query, startAfter,
  writeBatch, type Firestore,
} from 'firebase/firestore';
import { EXPENSES_COLLECTION, META_COLLECTION, RESTORE_OPERATION_DOC } from '@/repositories/firestorePaths';
import type { ReplaceFaultHooks } from '@/services/backupReplace';
import { commitRestoredExpenses, matchesRestoredExpense, readStoredExpenses, type RestoredExpenseWrite } from '@/services/restoreExpenseBatch';
import { restoreFenceUpdatePayload, type ExpenseCheckpoint, type ExpenseRecoveryDirection, type RestoreFence } from '@/services/restoreOperation';
import { RESTORE_BATCH_CHUNK_SIZE as PAGE_SIZE } from '@/services/restoreLimits';
import { chunkByCategory } from '@/utils/restoreBatches';

type TargetExpense = RestoredExpenseWrite & { categoryId: string };

export async function reconcileRestoreExpenses(
  db: Firestore,
  uid: string,
  direction: ExpenseRecoveryDirection,
  target: TargetExpense[],
  checkpoint: ExpenseCheckpoint | undefined,
  makeFence: (step: string, batchIndex?: number) => RestoreFence,
  faults?: ReplaceFaultHooks,
  capturedIds?: readonly string[],
): Promise<ExpenseCheckpoint> {
  const merge = direction === 'replace';
  const step = `${direction}-expenses`;
  const journal = doc(db, 'users', uid, META_COLLECTION, RESTORE_OPERATION_DOC);
  const expenses = collection(db, 'users', uid, EXPENSES_COLLECTION);
  const ids = new Set(target.map(row => row.id));
  const patch = (next: ExpenseCheckpoint, stage: string, index?: number) => ({
    ...restoreFenceUpdatePayload(makeFence(stage, index)),
    expenseCheckpoint: next,
  });
  let deleteBatches = 0;
  let index = 0;
  while (!checkpoint || checkpoint.stage === 'scan') {
    let page: string[];
    if (capturedIds) {
      page = capturedIds.slice(index * PAGE_SIZE, (index + 1) * PAGE_SIZE);
    } else {
      await faults?.beforeIo?.('read', `${direction}-expense-page`, PAGE_SIZE);
      const pageQuery = query(expenses, orderBy(documentId()),
        ...(checkpoint ? [startAfter(checkpoint.afterId)] : []), limit(PAGE_SIZE));
      const snapshot = await getDocsFromServer(pageQuery);
      page = snapshot.docs.map(row => row.id);
      faults?.onExpenseRead?.(page.length);
    }
    const extra = page.filter(id => !ids.has(id));
    const next: ExpenseCheckpoint = page.length === PAGE_SIZE
      ? { direction, stage: 'scan', afterId: page[page.length - 1] }
      : target.length ? { direction, stage: 'upsert', nextBatch: 0 } : { direction, stage: 'done' };
    if (extra.length) await faults?.beforeIo?.('delete', step);
    await faults?.beforeExpenseCommit?.({ writes: 1, deletes: extra.length });
    const batch = writeBatch(db);
    for (const id of extra) batch.delete(doc(expenses, id));
    batch.update(journal, patch(next, merge ? 'expenses_delete' : 'rollback_delete_expenses'));
    await batch.commit();
    await faults?.afterExpenseCommit?.(next);
    checkpoint = next;
    index++;
    if (extra.length && ++deleteBatches === faults?.failAfterExpenseDeleteBatch) {
      throw new Error('FAULT_INJECTED_AFTER_EXPENSE_DELETE_BATCH');
    }
  }

  if (checkpoint.stage === 'done') return checkpoint;
  // A file can be reordered without changing its fingerprint. Sort the targets before
  // splitting into category-safe batches so an ordinal refers to the same rows on retry.
  const chunks = chunkByCategory(target.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0), PAGE_SIZE);
  if (checkpoint.nextBatch > chunks.length) throw new Error('RESTORE_EXPENSE_CHECKPOINT_INVALID');
  let upsertBatches = 0;
  for (let batchIndex = checkpoint.nextBatch; batchIndex < chunks.length; batchIndex++) {
    const chunk = chunks[batchIndex];
    let entries = chunk;
    if (!capturedIds) {
      await faults?.beforeIo?.('read', `${direction}-expense-targets`, chunk.length);
      const stored = await readStoredExpenses(db, uid, chunk.map(row => row.id));
      faults?.onExpenseRead?.(stored.size);
      entries = chunk.filter(row => !matchesRestoredExpense(stored.get(row.id), row, merge));
    }
    const next: ExpenseCheckpoint = batchIndex + 1 === chunks.length
      ? { direction, stage: 'done' }
      : { direction, stage: 'upsert', nextBatch: batchIndex + 1 };
    if (entries.length) await faults?.beforeIo?.('write', step);
    await faults?.beforeExpenseCommit?.({ writes: entries.length + 1, deletes: 0 });
    await commitRestoredExpenses(db, uid, entries, {
      merge,
      patchBatch: batch => batch.update(journal, patch(next, merge ? 'expenses_upsert' : 'rollback_expenses', batchIndex)),
    });
    await faults?.afterExpenseCommit?.(next);
    checkpoint = next;
    if (entries.length && ++upsertBatches === faults?.failAfterExpenseUpsertBatch) {
      throw new Error('FAULT_INJECTED_AFTER_EXPENSE_UPSERT_BATCH');
    }
  }
  return { direction, stage: 'done' };
}
