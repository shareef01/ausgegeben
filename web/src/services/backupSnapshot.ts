/**
 * The Replace safety snapshot: a chunked copy of the account's categories, expenses,
 * budgets, recurring templates and preferences under /users/{userId}/restoreSnapshot/,
 * written before Replace changes anything and read back by rollback.
 */
import {
  collection,
  doc,
  deleteField,
  documentId,
  orderBy,
  startAfter,
  getDoc,
  getDocFromServer,
  getDocsFromServer,
  getCountFromServer,
  limit,
  query,
  runTransaction,
  setDoc,
  writeBatch,
  type DocumentData,
  type QuerySnapshot,
  type Transaction,
} from 'firebase/firestore';
import { getFirebaseFirestore } from '@/services/firebase';
import * as safety from '@/services/safetySnapshot';
import { readSnapshotV2, snapshotFormatVersion } from '@/services/safetySnapshotV2';
import { EXPENSES_COLLECTION, OCCURRENCES_COLLECTION, META_COLLECTION, RESTORE_OPERATION_DOC, RESTORE_SNAPSHOT_COLLECTION } from '@/repositories/firestorePaths';
import type { Category, Expense, SyncedPreferences } from '@/models/types';
import { validCategoryBudget, type CategoryBudget } from '@/services/categoryBudgets';
import { validTemplate, type RecurringTemplate } from '@/services/recurrence';
import { assertReceiptIdentities, type OccurrenceReceipt } from '@/services/recurringBackupSection';
import { storedExpenseRevision } from '@/services/restoreExpenseBatch';
import { MAX_SNAPSHOT_CHUNKS, SNAPSHOT_CHUNK_SIZE, SNAPSHOT_CLEANUP_PAGE_SIZE } from '@/services/restoreLimits';
import { checkSnapshotPayload, packSnapshotChunks } from '@/services/snapshotChunks';
import { RECOVERY_LEASE_DURATION_MS, restoreFenceUpdatePayload, type CaptureCheckpoint, type RestoreFence } from '@/services/restoreOperation';
import type { ReplaceFaultHooks, RestoreOperationDoc, SnapshotMeta } from '@/services/backupReplace';

function expenseSnapshotRow(e: Expense, now: number): Record<string, unknown> {
  return {
    id: e.id, amount: e.amount, dateMillis: e.dateMillis, categoryId: e.categoryId, note: e.note,
    transactionType: e.transactionType, updatedAt: e.updatedAt ?? now,
    ...(e.idempotencyKey ? { idempotencyKey: e.idempotencyKey } : {}),
    ...(e.deleted !== undefined ? { deleted: e.deleted } : {}),
    ...(e.cloudId ? { cloudId: e.cloudId } : {}),
    ...(e.categoryCloudId != null ? { categoryCloudId: e.categoryCloudId } : {}),
    ...(e.receiptImagePath != null ? { receiptImagePath: e.receiptImagePath } : {}),
  };
}

const expenseFields = new Set([
  'id', 'amount', 'dateMillis', 'categoryId', 'note', 'transactionType', 'updatedAt',
  'deleted', 'idempotencyKey', 'cloudId', 'categoryCloudId', 'receiptImagePath', 'deleteFence', 'writeFence',
]);

function captureExpense(id: string, data: Record<string, unknown>, now: number, categories: Map<string, Category>) {
  const reject = (field: string): never => { throw new Error(`SNAPSHOT_UNSUPPORTED_EXPENSE: ${id} (${field})`); };
  for (const field of Object.keys(data)) if (!expenseFields.has(field)) reject(field);
  const { amount, dateMillis, categoryId, note, transactionType, deleted } = data;
  if (typeof amount !== 'number' || amount <= 0 || amount >= 1e9 || Math.round(amount * 100) / 100 !== amount) reject('amount');
  if (typeof dateMillis !== 'number' || !Number.isInteger(dateMillis) || dateMillis < 946684800000 || dateMillis >= 4102444800000) reject('dateMillis');
  if (typeof categoryId !== 'string' || !categoryId.trim() || categoryId.length >= 64) return reject('categoryId');
  if (typeof note !== 'string' || note.length > 2000) reject('note');
  if (transactionType !== 'expense' && transactionType !== 'income' && transactionType !== 'transfer') reject('transactionType');
  const category = categories.get(categoryId);
  if (!category || category.deletionState || category.migrationState ||
    (categoryId !== '0' && category.transactionType !== transactionType)) reject('category reference');
  if (deleted !== undefined && typeof deleted !== 'boolean') reject('deleted');
  for (const [field, max] of [['idempotencyKey', 127], ['cloudId', 127], ['receiptImagePath', 511]] as const) {
    const value = data[field];
    if (value === undefined || (field === 'receiptImagePath' && value === null)) continue;
    if (typeof value !== 'string' || value.length > max) reject(field);
  }
  const legacyCategory = data.categoryCloudId;
  if (legacyCategory != null && !(typeof legacyCategory === 'string' && legacyCategory.length < 128) &&
    !(typeof legacyCategory === 'number' && Number.isFinite(legacyCategory))) reject('categoryCloudId');
  const revision = storedExpenseRevision(data.updatedAt);
  if (data.updatedAt !== undefined && (revision === null || revision < 1 || revision > now + 300_000)) reject('updatedAt');
  const row: Record<string, unknown> = { ...data, id, updatedAt: revision === null ? now : Math.trunc(revision) };
  delete row.deleteFence;
  delete row.writeFence;
  try {
    safety.expenses({ expenses: [row] }, 'capture');
  } catch (error) {
    if (error instanceof safety.InvalidSnapshotError) return reject(error.path.split('.').at(-1) ?? 'payload');
    throw error;
  }
  return row;
}

export async function assertSnapshotSourceCounts(
  uid: string,
  expected: { totalExpenses?: number; totalReceipts?: number },
) {
  const db = getFirebaseFirestore()!;
  if (expected.totalExpenses !== undefined) {
    const expenses = await getCountFromServer(collection(db, 'users', uid, EXPENSES_COLLECTION));
    if (expenses.data().count !== expected.totalExpenses) throw new Error('SNAPSHOT_SOURCE_COUNT_MISMATCH: expenses');
  }
  if (expected.totalReceipts === undefined) return;
  const receipts = await getCountFromServer(collection(db, 'users', uid, OCCURRENCES_COLLECTION));
  if (receipts.data().count !== expected.totalReceipts) throw new Error('SNAPSHOT_SOURCE_COUNT_MISMATCH: recurring receipts');
}

export async function readCaptureBaseline(userId: string, operationId: string) {
  const meta = await readSafetySnapshotMeta(userId);
  if (safety.operationId(meta) !== operationId) throw new Error('SNAPSHOT_OPERATION_MISMATCH');
  return { categories: safety.categories(meta), preferences: safety.preferences(meta) };
}

/** Persist source pages without rereading completed chunks, then seal the v1 headers. */
export async function captureSafetySnapshot(
  operation: RestoreOperationDoc,
  categories: Category[],
  preferences: SyncedPreferences | null,
  getMetadata: () => Promise<{ budgets: CategoryBudget[]; templates: RecurringTemplate[] }>,
  fence: () => RestoreFence,
  faults?: ReplaceFaultHooks,
  capturedIds?: string[],
): Promise<SnapshotMeta> {
  const db = getFirebaseFirestore();
  if (!db) throw new Error('FIRESTORE_UNAVAILABLE');
  const uid = operation.ownerUid;
  const journal = doc(db, 'users', uid, META_COLLECTION, RESTORE_OPERATION_DOC);
  const chunks = collection(db, 'users', uid, RESTORE_SNAPSHOT_COLLECTION);
  const meta = doc(chunks, 'meta');
  const base = { operationId: operation.operationId, ownerUid: uid, createdAt: operation.createdAt };
  const empty = { chunkCount: 0, receiptChunkCount: 0, totalExpenses: 0, totalReceipts: 0, totalCategories: categories.length };
  const categoriesById = new Map(categories.map(row => [row.id, row]));
  const commit = async (checkpoint: CaptureCheckpoint | undefined, write: (tx: Transaction) => void, seal?: SnapshotMeta) => {
    const authority = fence();
    await runTransaction(db, async tx => {
      const current = (await tx.get(journal)).data() as RestoreOperationDoc | undefined;
      if (current?.operationId !== operation.operationId || current.phase !== 'PREPARING' ||
          current.progress?.leaseHolder !== authority.holderId || current.progress.fencingToken !== authority.fencingToken) {
        throw new Error('LEASE_LOST');
      }
      write(tx);
      tx.update(journal, {
        ...restoreFenceUpdatePayload(authority),
        captureCheckpoint: seal ? deleteField() : checkpoint,
        ...(seal ? { phase: 'SNAPSHOT_READY', snapshotMeta: seal } : {}),
      });
    });
  };

  let cursor: CaptureCheckpoint = operation.captureCheckpoint ?? {
    stage: 'expenses', expenseChunks: 0, expenseRows: 0, receiptChunks: 0, receiptRows: 0, tail: 0, nextHeader: 0,
  };
  if (!operation.captureCheckpoint) {
    const { budgets, templates } = await getMetadata();
    const payload = {
      ...base, ...empty, preferences: preferences ?? {}, categoryBudgets: budgets, recurringTemplates: templates,
      categories: categories.map(row => ({
        id: row.id, name: row.name, iconName: row.iconName, colorInt: row.colorInt, transactionType: row.transactionType,
        sortOrder: row.sortOrder, updatedAt: row.updatedAt ?? operation.createdAt,
      })),
    };
    checkSnapshotPayload(payload);
    for (const budget of budgets) {
      const category = categoriesById.get(budget.categoryId);
      if (Object.keys(budget).length !== 4 || !validCategoryBudget(budget) ||
        Math.round(budget.monthlyLimit * 100) / 100 !== budget.monthlyLimit ||
        category?.transactionType !== 'expense' || category.migrationState) {
        throw new Error(`SNAPSHOT_UNSUPPORTED_BUDGET: ${budget.categoryId}`);
      }
    }
    for (const template of templates) {
      const category = categoriesById.get(template.categoryId);
      if (Object.keys(template).length !== 15 || !validTemplate(template) ||
        category?.transactionType !== template.transactionType || category.migrationState) {
        throw new Error(`SNAPSHOT_UNSUPPORTED_TEMPLATE: ${template.id}`);
      }
    }
    try {
      safety.categories(payload);
      safety.budgets(payload);
      if (preferences) {
        const parsed = safety.preferences(payload);
        if (!parsed || Object.keys(preferences).some(key => !Object.hasOwn(parsed, key)) ||
            (parsed.monthlyBudget != null && Math.round(parsed.monthlyBudget * 100) / 100 !== parsed.monthlyBudget)) {
          throw new Error('Unsupported preference');
        }
      }
    } catch (error) {
      const field = error instanceof safety.InvalidSnapshotError ? error.path : 'preferences';
      throw new Error(`SNAPSHOT_UNSUPPORTED_METADATA: ${field}`);
    }
    await commit(cursor, tx => tx.set(meta, payload));
  }
  let tail: Record<string, unknown>[] = [];
  if (cursor.tail && cursor.stage !== 'finalize') {
    const expense: boolean = cursor.stage === 'expenses';
    const name = expense ? 'chunk_' : 'receipt_chunk_';
    const count = expense ? cursor.expenseChunks : cursor.receiptChunks;
    const field = expense ? 'expenses' : 'recurringReceipts';
    const pending = (await getDocFromServer(doc(chunks, name + (count - 1)))).data();
    if (pending?.operationId !== operation.operationId || pending[field]?.length !== cursor.tail) {
      throw new Error('SNAPSHOT_CHUNK_MISSING_OR_CHANGED');
    }
    tail = pending[field];
  }
  while (cursor.stage !== 'finalize') {
    const expense: boolean = cursor.stage === 'expenses';
    const source = collection(db, 'users', uid, expense ? EXPENSES_COLLECTION : OCCURRENCES_COLLECTION);
    const name = expense ? 'chunk_' : 'receipt_chunk_';
    const field = expense ? 'expenses' : 'recurringReceipts';
    const count = expense ? cursor.expenseChunks : cursor.receiptChunks;
    await faults?.beforeCapturePage?.(cursor.stage, cursor.afterId);
    const page: QuerySnapshot<DocumentData> = await getDocsFromServer(query(source, orderBy(documentId()),
      ...(cursor.afterId ? [startAfter(cursor.afterId)] : []), limit(SNAPSHOT_CHUNK_SIZE)));
    if (page.metadata.hasPendingWrites) throw new Error('SNAPSHOT_SOURCE_PENDING_WRITES');
    const rows = expense
      ? page.docs.map(row => captureExpense(row.id, row.data(), operation.createdAt, categoriesById))
      : page.docs.map(row => {
        const data = row.data();
        if (Object.keys(data).length !== 4) throw new Error(`SNAPSHOT_UNSUPPORTED_RECEIPT: ${row.id}`);
        return { ...data, id: row.id };
      });
    if (!expense) {
      try {
        const receipts = safety.receipts(rows, 'capture');
        await assertReceiptIdentities(receipts);
      } catch {
        throw new Error(`SNAPSHOT_UNSUPPORTED_RECEIPT: after ${cursor.afterId ?? 'start of collection'}`);
      }
    }
    if (expense) {
      faults?.onExpenseRead?.(page.size);
      if (capturedIds) for (const row of page.docs) capturedIds.push(row.id);
    }
    const start = count - (tail.length ? 1 : 0);
    const payload = { ...base, chunkIndex: 0, chunkCount: 0, [field]: [] };
    const packed = rows.length ? packSnapshotChunks([...tail, ...rows], payload)
      : expense && count === 0 && page.size < SNAPSHOT_CHUNK_SIZE ? [[]] : [];
    const written = packed.length ? start + packed.length : count;
    if (written > MAX_SNAPSHOT_CHUNKS) throw new Error('SNAPSHOT_TOO_LARGE');
    if (packed.length) {
      const last = packed[packed.length - 1];
      tail = last.length < SNAPSHOT_CHUNK_SIZE ? last : [];
    }
    const { afterId: _after, ...metrics } = cursor;
    const done = page.size < SNAPSHOT_CHUNK_SIZE;
    cursor = {
      ...metrics,
      ...(expense ? { expenseChunks: written, expenseRows: cursor.expenseRows + rows.length }
        : { receiptChunks: written, receiptRows: cursor.receiptRows + rows.length }),
      stage: done ? expense ? 'receipts' : 'finalize' : cursor.stage,
      ...(done ? {} : { afterId: page.docs[page.size - 1].id }),
      tail: done ? 0 : tail.length,
    };
    await commit(cursor, tx => {
      packed.forEach((chunk, offset) => {
        const chunkIndex = start + offset;
        tx.set(doc(chunks, name + chunkIndex), { ...payload, chunkIndex, [field]: chunk });
      });
    });
    await faults?.afterCapturePage?.(cursor);
    if (done) tail = [];
  }

  const totalHeaders = cursor.expenseChunks + cursor.receiptChunks;
  while (cursor.nextHeader < totalHeaders) {
    const start = cursor.nextHeader;
    const end = Math.min(start + SNAPSHOT_CLEANUP_PAGE_SIZE, totalHeaders);
    const { expenseChunks, receiptChunks } = cursor;
    cursor = { ...cursor, nextHeader: end };
    await commit(cursor, tx => {
      for (let index = start; index < end; index++) {
        const name = index < expenseChunks ? `chunk_${index}` : `receipt_chunk_${index - expenseChunks}`;
        tx.update(doc(chunks, name), { chunkCount: index < expenseChunks ? expenseChunks : receiptChunks });
      }
    });
    await faults?.afterCapturePage?.(cursor);
  }
  const result = {
    chunkCount: cursor.expenseChunks, receiptChunkCount: cursor.receiptChunks,
    totalExpenses: cursor.expenseRows, totalReceipts: cursor.receiptRows, totalCategories: categories.length,
  };
  // A local delete can hide a document from an SDK query without marking any
  // surviving result as pending. The server aggregate skips local overlays.
  await assertSnapshotSourceCounts(uid, result);
  await commit(undefined, tx => tx.update(meta, { ...result }), result);
  return result;
}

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
  const expenseChunks = packSnapshotChunks(expenses.map(row => expenseSnapshotRow(row, now)), { ...chunkHeader, expenses: [] });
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
  if (snapshotFormatVersion(metaData) === 2) {
    return readSnapshotV2(
      metaData,
      async docId => {
        const snap = await getDocFromServer(doc(db, 'users', userId, RESTORE_SNAPSHOT_COLLECTION, docId));
        return snap.exists() ? (snap.data() as Record<string, unknown>) : null;
      },
      expected,
    );
  }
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
