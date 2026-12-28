import { categoryBudgetRepository } from '@/services/categoryBudgets';
import { recurringRepository } from '@/services/recurringRepository';
import { computeBackupFingerprint } from '@/services/backupReplace';
import { assertReceiptIdentities } from '@/services/recurringBackupSection';
import { collection, deleteField, doc, getCountFromServer, getDocFromServer, getDocsFromServer, documentId, query, where, runTransaction, writeBatch, type DocumentData, type Firestore } from 'firebase/firestore';
import { getFirebaseFirestore } from '@/services/firebase';
import { useAuthStore } from '@/services/authStore';
import { chunkByBudgetCheck, chunkByCategory } from '@/utils/restoreBatches';
import { commitRestoredExpenses, matchesRestoredExpense, readStoredExpenses } from '@/services/restoreExpenseBatch';
import { usePreferencesStore } from '@/services/preferencesStore';
import { sanitizeSyncedPreferences } from '@/services/preferencesSync';
import { beginCriticalOperation } from '@/services/staleBuild';
import { expenseRecoveryGeneration, expenseWriteFence } from '@/services/restoreOperation';
import {
  CATEGORIES_COLLECTION,
  EXPENSES_COLLECTION,
  META_COLLECTION,
  MERGE_PROGRESS_DOC,
  RESTORE_OPERATION_DOC,
  PREFERENCES_DOC,
  SETTINGS_COLLECTION,
} from '@/repositories/firestorePaths';
import {
  validateBackup,
  summarizeBackup,
  restoredCategoryRevision,
  writablePreferencesRevision,
  type AusgegebenBackup,
  type BackupSummary,
} from '@/services/backupFormat';
import type { SyncedPreferences, ThemeMode } from '@/models/types';

export const MAX_BACKUP_FILE_BYTES = 10 * 1024 * 1024; // 10 MB limit
export const RESTORE_BATCH_CHUNK_SIZE = 400; // Under Firestore 500-write batch limit

export interface RestoreResult {
  success: boolean;
  expensesRestored: number;
  categoriesRestored: number;
  preferencesRestored: boolean;
}

/**
 * Fault-injection seam for the merge restore, the same shape as `ReplaceFaultHooks` in
 * backupReplace.ts: it lets an emulator test put a concurrent write or a mid-restore failure at
 * an exact point instead of guessing at timing. Nothing in production passes it.
 */
export interface RestoreFaultHooks {
  /** Runs after the category batch committed and before the first expense batch starts. */
  afterCategories?: () => Promise<void> | void;
  beforeExpenseRead?: (ids: readonly string[]) => Promise<void> | void;
  afterExpenseBatch?: () => Promise<void> | void;
  afterBudget?: (categoryId: string) => Promise<void> | void;
  afterTemplate?: (templateId: string) => Promise<void> | void;
  afterReceiptBatch?: (ids: readonly string[]) => Promise<void> | void;
  /** Runs after the preference revision was computed and before the final preference write. */
  beforePreferences?: () => Promise<void> | void;
}

export interface MergeSettings {
  /** The account had transactions before this merge, so it keeps its currency and budget. */
  inUse: boolean;
  currency: string;
  monthlyBudget: number | null;
}

/**
 * Ends the operation id of a merge that started in an account without transactions. A retry
 * finds the rows of the first attempt and could no longer tell.
 */
const NEW_ACCOUNT_MARK = ':new';

async function hasTransactions(db: Firestore, uid: string): Promise<boolean> {
  const expenses = collection(db, 'users', uid, EXPENSES_COLLECTION);
  // Deleted rows stay on the server and don't count. Live rows carry no `deleted` field, so
  // no single filter finds them.
  const [all, deleted] = await Promise.all([
    getCountFromServer(expenses),
    getCountFromServer(query(expenses, where('deleted', '==', true))),
  ]);
  return all.data().count > deleted.data().count;
}

/** The account's own currency and budget: the stored ones, or a newer change on this device. */
function accountMoneySettings(stored: DocumentData | undefined): Pick<SyncedPreferences, 'currency' | 'monthlyBudget'> {
  const local = usePreferencesStore.getState();
  const newest = stored && (stored.updatedAt ?? 0) >= local.preferencesUpdatedAt ? stored : local;
  return { currency: newest.currency ?? 'EUR', monthlyBudget: newest.monthlyBudget ?? null };
}

function resumesMerge(current: DocumentData | undefined, fingerprint: string, generation: string): boolean {
  return current?.fingerprint === fingerprint && current.generation === generation && current.platform === 'web';
}

/** What `restoreBackup` will do with the currency and budget, for the confirmation. */
export async function readMergeSettings(backup: AusgegebenBackup, uid: string): Promise<MergeSettings> {
  const db = getFirebaseFirestore();
  if (!db) throw new Error('FIRESTORE_UNAVAILABLE');
  const [prefs, progress, recovery, used] = await Promise.all([
    getDocFromServer(doc(db, 'users', uid, SETTINGS_COLLECTION, PREFERENCES_DOC)),
    getDocFromServer(doc(db, 'users', uid, META_COLLECTION, MERGE_PROGRESS_DOC)),
    getDocFromServer(doc(db, 'users', uid, META_COLLECTION, RESTORE_OPERATION_DOC)),
    hasTransactions(db, uid),
  ]);
  const resumes = resumesMerge(progress.data(), await computeBackupFingerprint(backup), expenseRecoveryGeneration(recovery.data()));
  return {
    inUse: resumes ? !String(progress.data()!.operationId).endsWith(NEW_ACCOUNT_MARK) : used,
    ...accountMoneySettings(prefs.data()),
  };
}

/**
 * Validates and parses a user-selected backup file before any Firestore writes are attempted.
 * Enforces file size bounds and Schema v1 validation rules.
 */
export async function readAndValidateBackupFile(
  file: File,
): Promise<{ backup: AusgegebenBackup; summary: BackupSummary }> {
  if (file.size > MAX_BACKUP_FILE_BYTES) {
    throw new Error('BACKUP_FILE_TOO_LARGE');
  }

  let text: string;
  try {
    text = await file.text();
  } catch {
    throw new Error('BACKUP_READ_ERROR');
  }

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error('INVALID_JSON');
  }

  const validation = validateBackup(json);
  if (!validation.valid) {
    throw new Error(`VALIDATION_FAILED: ${validation.errors.join('; ')}`);
  }
  // Receipt identity needs a SHA-256 digest, so it is checked here rather than in the
  // synchronous validateBackup. Receipts are immutable once written: refuse the whole file.
  if (validation.backup.schemaVersion === 3 && validation.backup.recurring) {
    try {
      await assertReceiptIdentities(validation.backup.recurring.receipts);
    } catch (err) {
      throw new Error(`VALIDATION_FAILED: Invalid recurring section: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    backup: validation.backup,
    summary: summarizeBackup(validation.backup),
  };
}

/**
 * Safely restores backup data into the authenticated user's account using merge/upsert semantics.
 *
 * Guarantees:
 * 1. Bounded to expected authenticated UID (refuses if session changed).
 * 2. Writes categories before expenses (satisfying Firestore rules foreign-key constraint).
 * 3. Chunks writes into batches of <= 400 documents.
 * 4. Merges onto stable document IDs (repeat restore is idempotent and does not create duplicates).
 * 5. Updates preferences with monotonic timestamp and syncs local + cloud stores.
 * 6. Keeps the currency and monthly budget of an account that has transactions, unless
 *    `useFileSettings` says otherwise. Amounts are never converted (FIN-002).
 */
export async function restoreBackup(
  backup: AusgegebenBackup,
  expectedUid: string,
  faultHooks?: RestoreFaultHooks,
  { useFileSettings = false }: { useFileSettings?: boolean } = {},
): Promise<RestoreResult> {
  const user = useAuthStore.getState().user;
  if (!user || user.uid !== expectedUid) {
    throw new Error('AUTH_ACCOUNT_CHANGED');
  }
  if (!user.emailVerified) {
    throw new Error('EMAIL_NOT_VERIFIED');
  }

  const db = getFirebaseFirestore();
  if (!db) {
    throw new Error('FIRESTORE_UNAVAILABLE');
  }

  const releaseCritical = beginCriticalOperation();
  try {
    // Refuse mismatched recurring receipts before anything is written.
    if (backup.schemaVersion === 3 && backup.recurring) {
      await assertReceiptIdentities(backup.recurring.receipts);
    }

    // Pre-flight check (AUD-005): the preferences write is the LAST step, and the rules require
    // its revision to exceed whatever is already stored while staying inside their five-minute
    // future window. Compute it from the stored document now, so a window in which nothing can
    // be written refuses the restore before a single category or expense lands.
    const storedPrefsSnap = await getDocFromServer(
      doc(db, 'users', expectedUid, SETTINGS_COLLECTION, PREFERENCES_DOC),
    );
    const storedRevision = storedPrefsSnap.exists()
      ? (storedPrefsSnap.data()?.updatedAt as number | undefined) ?? null
      : null;
    const newTimestamp = writablePreferencesRevision(backup.preferences.preferencesUpdatedAt, storedRevision);
    if (newTimestamp === null) {
      throw new Error('PREFERENCES_REVISION_UNWRITABLE');
    }

    const progressRef = doc(db, 'users', expectedUid, META_COLLECTION, MERGE_PROGRESS_DOC);
    const restoreRef = doc(db, 'users', expectedUid, META_COLLECTION, RESTORE_OPERATION_DOC);
    const fingerprint = await computeBackupFingerprint(backup);
    const used = await hasTransactions(db, expectedUid);
    const progress = await runTransaction(db, async tx => {
      const recovery = (await tx.get(restoreRef)).data();
      const current = (await tx.get(progressRef)).data();
      const generation = expenseRecoveryGeneration(recovery);
      if (current && resumesMerge(current, fingerprint, generation)) {
        return { operationId: current.operationId as string, nextBatch: current.nextBatch as number, generation };
      }
      const next = { operationId: crypto.randomUUID() + (used ? '' : NEW_ACCOUNT_MARK), nextBatch: 0 };
      tx.set(progressRef, { ...next, fingerprint, generation, platform: 'web' });
      return { ...next, generation };
    });
    const orderById = <T extends { id: string }>(rows: readonly T[]) =>
      [...rows].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const categoryBatches = chunkByBudgetCheck(orderById(backup.categories), RESTORE_BATCH_CHUNK_SIZE,
      undefined, c => c.transactionType !== 'expense');
    const expenseBatches = chunkByCategory(orderById(backup.expenses), RESTORE_BATCH_CHUNK_SIZE);
    const budgetItems = [...(backup.categoryBudgets ?? [])]
      .sort((a, b) => a.categoryId < b.categoryId ? -1 : a.categoryId > b.categoryId ? 1 : 0);
    const templateItems = backup.schemaVersion === 3 && backup.recurring
      ? orderById(backup.recurring.templates) : [];
    const sortedReceipts = backup.schemaVersion === 3 && backup.recurring
      ? orderById(backup.recurring.receipts) : [];
    const receiptBatches: typeof sortedReceipts[] = [];
    for (let i = 0; i < sortedReceipts.length; i += RESTORE_BATCH_CHUNK_SIZE) {
      receiptBatches.push(sortedReceipts.slice(i, i + RESTORE_BATCH_CHUNK_SIZE));
    }
    const expenseOffset = categoryBatches.length;
    const budgetOffset = expenseOffset + expenseBatches.length;
    const templateOffset = budgetOffset + budgetItems.length;
    const receiptOffset = templateOffset + templateItems.length;
    const totalBatches = receiptOffset + receiptBatches.length;
    if (!Number.isInteger(progress.nextBatch) || progress.nextBatch < 0 || progress.nextBatch > totalBatches) {
      throw new Error('MERGE_CHECKPOINT_INVALID');
    }
    const pendingCategories = categoryBatches.slice(progress.nextBatch).flat();
    const existing = new Map<string, Record<string, unknown>>();
    const categories = collection(db, 'users', expectedUid, CATEGORIES_COLLECTION);
    for (let start = 0; start < pendingCategories.length; start += 30) {
      const ids = pendingCategories.slice(start, start + 30).map(row => row.id);
      const page = await getDocsFromServer(query(categories, where(documentId(), 'in', ids)));
      for (const row of page.docs) existing.set(row.id, row.data());
    }
    for (const category of pendingCategories) {
      const stored = existing.get(category.id);
      if (stored?.transactionType && stored.transactionType !== category.transactionType) {
        throw new Error(`CATEGORY_TYPE_CONFLICT: ${category.id}`);
      }
      if (stored?.deletionState === 'deleting' || stored?.migrationState === 'migrating') {
        throw new Error(`CATEGORY_BUSY: ${category.id}`);
      }
    }
    for (let index = progress.nextBatch; index < categoryBatches.length; index++) {
      const batch = writeBatch(db);
      for (const category of categoryBatches[index]) {
        const revision = existing.get(category.id)?.updatedAt;
        batch.set(doc(categories, category.id), {
          name: category.name.trim().slice(0, 80), iconName: category.iconName.slice(0, 63),
          colorInt: category.colorInt | 0, transactionType: category.transactionType,
          sortOrder: Math.max(0, Math.trunc(category.sortOrder)), id: category.id,
          updatedAt: restoredCategoryRevision(category.updatedAt, Date.now(), typeof revision === 'number' ? revision : undefined),
        }, { merge: true });
      }
      batch.update(progressRef, { operationId: progress.operationId, nextBatch: index + 1 });
      await batch.commit();
    }

    await faultHooks?.afterCategories?.();
    const expenseStart = Math.max(0, progress.nextBatch - categoryBatches.length);
    for (let index = expenseStart; index < expenseBatches.length; index++) {
      const proposed = expenseBatches[index].map(e => ({
        id: e.id,
        payload: {
          amount: Math.round(e.amount * 100) / 100,
          dateMillis: Math.trunc(e.dateMillis),
          categoryId: e.categoryId,
          note: (e.note ?? '').slice(0, 2000),
          transactionType: e.transactionType,
          id: e.id,
          deleted: deleteField(),
          deleteFence: deleteField(),
        },
      }));
      const ids = proposed.map(row => row.id);
      await faultHooks?.beforeExpenseRead?.(ids);
      const current = await readStoredExpenses(db, expectedUid, ids);
      const writeFence = expenseWriteFence(progress.generation);
      const remaining = proposed.filter(row => !matchesRestoredExpense(current.get(row.id), row, true))
        .map(row => ({ ...row, payload: { ...row.payload, writeFence } }));
      await commitRestoredExpenses(db, expectedUid, remaining, {
        patchBatch: batch => batch.update(progressRef, {
          operationId: progress.operationId, nextBatch: categoryBatches.length + index + 1,
        }),
      });
      await faultHooks?.afterExpenseBatch?.();
    }

    const budgetStart = Math.max(0, progress.nextBatch - budgetOffset);
    for (let index = budgetStart; index < budgetItems.length; index++) {
      const budget = budgetItems[index];
      await categoryBudgetRepository.restore(expectedUid, budget, budget.categoryId, undefined, tx => {
        tx.update(progressRef, { operationId: progress.operationId, nextBatch: budgetOffset + index + 1 });
      });
      await faultHooks?.afterBudget?.(budget.categoryId);
    }

    const templateStart = Math.max(0, progress.nextBatch - templateOffset);
    for (let index = templateStart; index < templateItems.length; index++) {
      const template = templateItems[index];
      await recurringRepository.restoreTemplate(expectedUid, template, template.id, undefined, tx => {
        tx.update(progressRef, { operationId: progress.operationId, nextBatch: templateOffset + index + 1 });
      });
      await faultHooks?.afterTemplate?.(template.id);
    }

    const receiptStart = Math.max(0, progress.nextBatch - receiptOffset);
    for (let index = receiptStart; index < receiptBatches.length; index++) {
      const chunk = receiptBatches[index];
      await recurringRepository.restoreReceiptBatch(expectedUid, chunk, batch => {
        batch.update(progressRef, { operationId: progress.operationId, nextBatch: receiptOffset + index + 1 });
      });
      await faultHooks?.afterReceiptBatch?.(chunk.map(r => r.id));
    }

    // 3. Restore preferences — `newTimestamp` was computed and validated in the pre-flight.
    const currentPrefs = usePreferencesStore.getState();
    const takeFileSettings = useFileSettings || progress.operationId.endsWith(NEW_ACCOUNT_MARK);
    const syncedWith = (money: Pick<SyncedPreferences, 'currency' | 'monthlyBudget'>) => sanitizeSyncedPreferences({
      ...money,
      locale: backup.preferences.locale ?? currentPrefs.locale,
      themeMode: (backup.preferences.themeMode as ThemeMode) ?? currentPrefs.themeMode,
      onboardingComplete: true,
      dailyReminder: currentPrefs.dailyReminder,
      reminderHour: currentPrefs.reminderHour,
      reminderMinute: currentPrefs.reminderMinute,
      analyticsPeriod: currentPrefs.analyticsPeriod,
      updatedAt: newTimestamp,
    });

    const prefRef = doc(db, 'users', expectedUid, SETTINGS_COLLECTION, PREFERENCES_DOC);
    await faultHooks?.beforePreferences?.();
    const synced = await runTransaction(db, async tx => {
      const current = (await tx.get(progressRef)).data();
      const stored = (await tx.get(prefRef)).data();
      if (current?.operationId !== progress.operationId || current.nextBatch !== totalBatches) {
        throw new Error('MERGE_CHECKPOINT_CHANGED');
      }
      const next = syncedWith(takeFileSettings
        ? { currency: backup.preferences.currency, monthlyBudget: backup.preferences.monthlyBudget }
        : accountMoneySettings(stored));
      tx.set(prefRef, next, { merge: true });
      tx.delete(progressRef);
      return next;
    });
    usePreferencesStore.getState().applySyncedPreferences(synced);

    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('ausgegeben:data-changed'));
    }

    return {
      success: true,
      expensesRestored: backup.expenses.length,
      categoriesRestored: backup.categories.length,
      preferencesRestored: true,
    };
  } finally {
    releaseCritical();
  }
}
