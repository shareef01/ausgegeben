/**
 * The Replace safety snapshot: a chunked copy of the account's categories, expenses,
 * budgets, recurring templates and preferences under /users/{userId}/restoreSnapshot/,
 * written before Replace changes anything and read back by rollback.
 */
import {
  collection,
  doc,
  getDoc,
  getDocFromServer,
  getDocsFromServer,
  limit,
  query,
  runTransaction,
  setDoc,
  writeBatch,
} from 'firebase/firestore';
import { getFirebaseFirestore } from '@/services/firebase';
import * as safety from '@/services/safetySnapshot';
import { META_COLLECTION, RESTORE_OPERATION_DOC, RESTORE_SNAPSHOT_COLLECTION } from '@/repositories/firestorePaths';
import type { Category, Expense, SyncedPreferences } from '@/models/types';
import type { CategoryBudget } from '@/services/categoryBudgets';
import type { RecurringTemplate } from '@/services/recurrence';
import type { OccurrenceReceipt } from '@/services/recurringBackupSection';
import { SNAPSHOT_CLEANUP_PAGE_SIZE } from '@/services/restoreLimits';
import { checkSnapshotPayload, packSnapshotChunks } from '@/services/snapshotChunks';
import { RECOVERY_LEASE_DURATION_MS } from '@/services/restoreOperation';
import type { SnapshotMeta } from '@/services/backupReplace';

/**
 * Creates persistent, chunked safety snapshot documents under /users/{userId}/restoreSnapshot/.
 */
export async function createSafetySnapshot(
  userId: string,
  operationId: string,
  expenses: Expense[],
  categories: Category[],
  preferences: SyncedPreferences | null,
  categoryBudgets?: CategoryBudget[],
  recurringTemplates?: RecurringTemplate[],
  recurringReceipts?: OccurrenceReceipt[],
  lease?: { holderId: string; fencingToken: number },
): Promise<SnapshotMeta> {
  const db = getFirebaseFirestore();
  if (!db) throw new Error('FIRESTORE_UNAVAILABLE');

  const now = Date.now();
  const journal = doc(db, 'users', userId, META_COLLECTION, RESTORE_OPERATION_DOC);
  const writeChunk = async (id: string, payload: object) => {
    const ref = doc(db, 'users', userId, RESTORE_SNAPSHOT_COLLECTION, id);
    if (!lease) return setDoc(ref, payload);
    await runTransaction(db, async tx => {
      const current = (await tx.get(journal)).data();
      if (current?.operationId !== operationId || current.phase !== 'PREPARING' ||
          current.progress?.leaseHolder !== lease.holderId ||
          current.progress?.fencingToken !== lease.fencingToken) {
        throw new Error('LEASE_LOST');
      }
      const currentTime = Date.now();
      if (current.progress.leaseExpiresAt - currentTime < RECOVERY_LEASE_DURATION_MS / 3) {
        tx.update(journal, { 'progress.leaseExpiresAt': currentTime + RECOVERY_LEASE_DURATION_MS });
      }
      tx.set(ref, payload);
    });
  };
  const base = { operationId, ownerUid: userId, createdAt: now };
  const chunkHeader = { ...base, chunkIndex: 0, chunkCount: 0 };
  const expenseChunks = packSnapshotChunks(expenses.map((e) => ({
    id: e.id,
    amount: e.amount,
    dateMillis: e.dateMillis,
    categoryId: e.categoryId,
    note: e.note,
    transactionType: e.transactionType,
    updatedAt: e.updatedAt ?? now,
    ...(e.idempotencyKey ? { idempotencyKey: e.idempotencyKey } : {}),
    ...(e.deleted !== undefined ? { deleted: e.deleted } : {}),
    ...(e.cloudId ? { cloudId: e.cloudId } : {}),
    ...(e.categoryCloudId != null ? { categoryCloudId: e.categoryCloudId } : {}),
    ...(e.receiptImagePath != null ? { receiptImagePath: e.receiptImagePath } : {}),
  })), { ...chunkHeader, expenses: [] });
  // Older readers expect at least one expense chunk, even for an empty account.
  if (expenseChunks.length === 0) expenseChunks.push([]);
  const receiptChunks = packSnapshotChunks((recurringReceipts ?? []).map((r) => ({
    id: r.id,
    templateId: r.templateId,
    scheduledDate: r.scheduledDate,
    expenseId: r.expenseId,
    createdAt: r.createdAt,
  })), { ...chunkHeader, recurringReceipts: [] });
  const chunkCount = expenseChunks.length;
  const receiptChunkCount = receiptChunks.length;

  // Preflight all payloads before writing metadata or chunks.
  const meta = {
    ...base,
    chunkCount,
    receiptChunkCount,
    totalExpenses: expenses.length,
    totalCategories: categories.length,
    totalReceipts: recurringReceipts?.length ?? 0,
    preferences: preferences ?? {},
    ...(categoryBudgets ? { categoryBudgets } : {}),
    ...(recurringTemplates ? { recurringTemplates } : {}),
    categories: categories.map((c) => ({
      id: c.id,
      name: c.name,
      iconName: c.iconName,
      colorInt: c.colorInt,
      transactionType: c.transactionType,
      sortOrder: c.sortOrder,
      updatedAt: c.updatedAt ?? now,
    })),
  };
  checkSnapshotPayload(meta);
  const metaRef = doc(db, 'users', userId, RESTORE_SNAPSHOT_COLLECTION, 'meta');
  await writeChunk('meta', meta);

  for (const [chunkIndex, rows] of expenseChunks.entries()) {
    await writeChunk(`chunk_${chunkIndex}`, { ...base, chunkIndex, chunkCount, expenses: rows });
  }
  for (const [chunkIndex, rows] of receiptChunks.entries()) {
    await writeChunk(`receipt_chunk_${chunkIndex}`, { ...base, chunkIndex, chunkCount: receiptChunkCount, recurringReceipts: rows });
  }

  // Verify write back
  const metaSnap = await getDoc(metaRef);
  if (!metaSnap.exists()) {
    throw new Error('SNAPSHOT_VERIFICATION_FAILED: meta missing');
  }

  return {
    chunkCount,
    receiptChunkCount,
    totalReceipts: recurringReceipts?.length ?? 0,
    totalExpenses: expenses.length,
    totalCategories: categories.length,
  };
}

async function readSafetySnapshotMeta(userId: string): Promise<Record<string, unknown>> {
  const db = getFirebaseFirestore();
  if (!db) throw new Error('FIRESTORE_UNAVAILABLE');
  const snapshot = await getDocFromServer(doc(db, 'users', userId, RESTORE_SNAPSHOT_COLLECTION, 'meta'));
  if (!snapshot.exists()) throw new Error('SNAPSHOT_NOT_FOUND');
  return snapshot.data();
}

/** A rollback with a committed done checkpoint needs only its final settings. */
export async function readRollbackSettings(userId: string) {
  const meta = await readSafetySnapshotMeta(userId);
  const categoryBudgets = safety.budgets(meta);
  safety.checkUniqueIds(categoryBudgets?.map(row => row.categoryId), 'meta.categoryBudgets');
  return { operationId: safety.operationId(meta), preferences: safety.preferences(meta), categoryBudgets };
}

/**
 * Reads back the stored safety snapshot.
 */
export async function readSafetySnapshot(userId: string, expected?: SnapshotMeta): Promise<{
  operationId: string;
  expenses: Expense[];
  categories: Category[];
  preferences: SyncedPreferences | null;
  categoryBudgets?: CategoryBudget[];
  recurringTemplates?: RecurringTemplate[];
  recurringReceipts?: OccurrenceReceipt[];
}> {
  const db = getFirebaseFirestore();
  if (!db) throw new Error('FIRESTORE_UNAVAILABLE');

  // Validate every row and declared count before applying a fresh rollback.
  const metaData = await readSafetySnapshotMeta(userId);
  const snapshotOperationId = safety.operationId(metaData);
  const snapshotChunkCount = safety.chunkCount(metaData, 'chunkCount');
  safety.requireCount(expected?.chunkCount ?? null, snapshotChunkCount, 'meta.chunkCount');
  const snapshotCategories = safety.categories(metaData);
  safety.requireCount(
    safety.declaredCount(metaData, 'totalCategories'),
    snapshotCategories.length,
    'meta.totalCategories',
  );
  const snapshotPreferences = safety.preferences(metaData);
  const snapshotBudgets = safety.budgets(metaData);
  const snapshotTemplates = safety.templates(metaData);

  const allExpenses: Expense[] = [];
  for (let i = 0; i < snapshotChunkCount; i++) {
    const chunkRef = doc(db, 'users', userId, RESTORE_SNAPSHOT_COLLECTION, `chunk_${i}`);
    const chunkSnap = await getDocFromServer(chunkRef);
    if (!chunkSnap.exists() || chunkSnap.data().operationId !== snapshotOperationId) throw new Error('SNAPSHOT_CHUNK_MISSING_OR_CHANGED');
    const data = chunkSnap.data();
    safety.checkChunkHeader(data, `chunk_${i}`, i, snapshotChunkCount);
    allExpenses.push(...safety.expenses(data, `chunk_${i}`));
  }
  safety.requireCount(safety.declaredCount(metaData, 'totalExpenses'), allExpenses.length, 'meta.totalExpenses');
  safety.requireCount(expected?.totalExpenses ?? null, allExpenses.length, 'meta.totalExpenses');
  safety.requireCount(expected?.totalCategories ?? null, snapshotCategories.length, 'meta.totalCategories');

  const allReceipts: OccurrenceReceipt[] = [];
  const receiptChunkCount = safety.chunkCount(metaData, 'receiptChunkCount', 'meta', 0);
  safety.requireCount(expected?.receiptChunkCount ?? null, receiptChunkCount, 'meta.receiptChunkCount');
  if (receiptChunkCount > 0) {
    for (let i = 0; i < receiptChunkCount; i++) {
      const chunkRef = doc(db, 'users', userId, RESTORE_SNAPSHOT_COLLECTION, `receipt_chunk_${i}`);
      const chunkSnap = await getDocFromServer(chunkRef);
      // Fail closed like the expense chunks: rollback replaces the receipts collection
      // with this list, so a dropped chunk would re-materialise those occurrences.
      if (!chunkSnap.exists() || chunkSnap.data().operationId !== snapshotOperationId) {
        throw new Error('SNAPSHOT_CHUNK_MISSING_OR_CHANGED');
      }
      const data = chunkSnap.data() as Record<string, unknown>;
      safety.checkChunkHeader(data, `receipt_chunk_${i}`, i, receiptChunkCount);
      allReceipts.push(...safety.receipts(data.recurringReceipts, `receipt_chunk_${i}.recurringReceipts`));
    }
  } else {
    allReceipts.push(...safety.receipts(metaData.recurringReceipts, 'meta.recurringReceipts'));
  }
  safety.requireCount(safety.declaredCount(metaData, 'totalReceipts'), allReceipts.length, 'meta.totalReceipts');
  safety.requireCount(expected?.totalReceipts ?? null, allReceipts.length, 'meta.totalReceipts');
  safety.checkUniqueIds(allExpenses.map(row => row.id), 'expenses');
  safety.checkUniqueIds(allReceipts.map(row => row.id), 'recurringReceipts');
  safety.checkUniqueIds(snapshotCategories.map(row => row.id), 'meta.categories');
  safety.checkUniqueIds(snapshotBudgets?.map(row => row.categoryId), 'meta.categoryBudgets');
  safety.checkUniqueIds(snapshotTemplates?.map(row => row.id), 'meta.recurringTemplates');

  return {
    categoryBudgets: snapshotBudgets,
    recurringTemplates: snapshotTemplates,
    recurringReceipts: allReceipts,
    operationId: snapshotOperationId,
    expenses: allExpenses,
    categories: snapshotCategories,
    preferences: snapshotPreferences,
  };
}

/**
 * Deletes all snapshot documents.
 */
export async function deleteSafetySnapshot(userId: string): Promise<void> {
  const db = getFirebaseFirestore();
  if (!db) return;

  const page = query(collection(db, 'users', userId, RESTORE_SNAPSHOT_COLLECTION), limit(SNAPSHOT_CLEANUP_PAGE_SIZE));
  for (;;) {
    const snapshot = await getDocsFromServer(page);
    if (snapshot.empty) return;
    const batch = writeBatch(db);
    for (const entry of snapshot.docs) batch.delete(entry.ref);
    await batch.commit();
    if (snapshot.size < SNAPSHOT_CLEANUP_PAGE_SIZE) return;
  }
}
