import { categoryBudgetRepository } from '@/services/categoryBudgets';
import { recurringRepository } from '@/services/recurringRepository';
import { computeBackupFingerprint } from '@/services/backupReplace';
import { assertReceiptIdentities } from '@/services/recurringBackupSection';
import { collection, deleteField, doc, getDocFromServer, getDocsFromServer, documentId, query, where, runTransaction, writeBatch } from 'firebase/firestore';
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
  /** Runs after the preference revision was computed and before the final preference write. */
  beforePreferences?: () => Promise<void> | void;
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
 */
export async function restoreBackup(
  backup: AusgegebenBackup,
  expectedUid: string,
  faultHooks?: RestoreFaultHooks,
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
    const progress = await runTransaction(db, async tx => {
      const recovery = (await tx.get(restoreRef)).data();
      const current = (await tx.get(progressRef)).data();
      const generation = expenseRecoveryGeneration(recovery);
      if (current?.fingerprint === fingerprint && current.generation === generation && current.platform === 'web') {
        return { operationId: current.operationId as string, nextBatch: current.nextBatch as number, generation };
      }
      const next = { operationId: crypto.randomUUID(), nextBatch: 0 };
      tx.set(progressRef, { ...next, fingerprint, generation, platform: 'web' });
      return { ...next, generation };
    });
    const orderById = <T extends { id: string }>(rows: readonly T[]) =>
      [...rows].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const categoryBatches = chunkByBudgetCheck(orderById(backup.categories), RESTORE_BATCH_CHUNK_SIZE,
      undefined, c => c.transactionType !== 'expense');
    const expenseBatches = chunkByCategory(orderById(backup.expenses), RESTORE_BATCH_CHUNK_SIZE);
    const totalBatches = categoryBatches.length + expenseBatches.length;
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

    for (const budget of backup.categoryBudgets ?? []) {
      await categoryBudgetRepository.restore(expectedUid, budget, budget.categoryId);
    }

    if (backup.schemaVersion === 3 && backup.recurring) {
      for (const template of backup.recurring.templates) {
        await recurringRepository.restoreTemplate(expectedUid, template, template.id);
      }
      await recurringRepository.restoreReceipts(expectedUid, backup.recurring.receipts);
    }

    // 3. Restore preferences — `newTimestamp` was computed and validated in the pre-flight.
    const currentPrefs = usePreferencesStore.getState();
    const synced: SyncedPreferences = sanitizeSyncedPreferences({
      currency: backup.preferences.currency,
      locale: backup.preferences.locale ?? currentPrefs.locale,
      themeMode: (backup.preferences.themeMode as ThemeMode) ?? currentPrefs.themeMode,
      onboardingComplete: true,
      dailyReminder: currentPrefs.dailyReminder,
      reminderHour: currentPrefs.reminderHour,
      reminderMinute: currentPrefs.reminderMinute,
      analyticsPeriod: currentPrefs.analyticsPeriod,
      monthlyBudget: backup.preferences.monthlyBudget,
      updatedAt: newTimestamp,
    });

    const prefRef = doc(db, 'users', expectedUid, SETTINGS_COLLECTION, PREFERENCES_DOC);
    await faultHooks?.beforePreferences?.();
    await runTransaction(db, async tx => {
      const current = (await tx.get(progressRef)).data();
      if (current?.operationId !== progress.operationId || current.nextBatch !== totalBatches) {
        throw new Error('MERGE_CHECKPOINT_CHANGED');
      }
      tx.set(prefRef, synced, { merge: true });
      tx.delete(progressRef);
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
