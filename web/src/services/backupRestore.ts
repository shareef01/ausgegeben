import { categoryBudgetRepository } from '@/services/categoryBudgets';
import { recurringRepository } from '@/services/recurringRepository';
import { assertReceiptIdentities } from '@/services/recurringBackupSection';
import { collection, deleteField, doc, getDocFromServer, getDocsFromServer, setDoc, writeBatch } from 'firebase/firestore';
import { getFirebaseFirestore } from '@/services/firebase';
import { useAuthStore } from '@/services/authStore';
import { chunkByBudgetCheck, chunkByCategory } from '@/utils/restoreBatches';
import { commitRestoredExpenses, matchesRestoredExpense, readStoredExpenses } from '@/services/restoreExpenseBatch';
import { usePreferencesStore } from '@/services/preferencesStore';
import { sanitizeSyncedPreferences } from '@/services/preferencesSync';
import { beginCriticalOperation } from '@/services/staleBuild';
import {
  CATEGORIES_COLLECTION,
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

    // Pre-flight check: query existing categories from server to detect conflicting transactionType or busy state
    const catColRef = collection(db, 'users', expectedUid, CATEGORIES_COLLECTION);
    const existingCatsSnap = await getDocsFromServer(catColRef);
    const existingCatsById = new Map<string, Record<string, unknown>>(
      existingCatsSnap.docs.map((d) => [d.id, d.data() as Record<string, unknown>]),
    );

    for (const c of backup.categories) {
      const existing = existingCatsById.get(c.id);
      if (existing && existing.transactionType && existing.transactionType !== c.transactionType) {
        throw new Error(`CATEGORY_TYPE_CONFLICT: ${c.id}`);
      }
      // The merge leaves these markers in place, and the rules refuse new expenses for a
      // category being deleted and budgets for one being migrated. Without this check the
      // restore failed only after every category (and earlier expense batches) had been
      // written. Refuse before the first write instead; the operation finishes on its own.
      if (existing && (existing.deletionState === 'deleting' || existing.migrationState === 'migrating')) {
        throw new Error(`CATEGORY_BUSY: ${c.id}`);
      }
    }

    // 1. Write categories in chunks of RESTORE_BATCH_CHUNK_SIZE, budgeted by document access:
    // a non-expense category costs the rules one `existsAfter(categoryBudgets/{id})` call per
    // batch, and the batch may only make 20 in total (AUD-001).
    for (const chunk of chunkByBudgetCheck(
      backup.categories,
      RESTORE_BATCH_CHUNK_SIZE,
      undefined,
      (c) => c.transactionType !== 'expense',
    )) {
      const batch = writeBatch(db);
      for (const c of chunk) {
        const ref = doc(db, 'users', expectedUid, CATEGORIES_COLLECTION, c.id);
        const rawExistingUpdatedAt = existingCatsById.get(c.id)?.updatedAt;
        const existingUpdatedAt = typeof rawExistingUpdatedAt === 'number' ? rawExistingUpdatedAt : undefined;
        batch.set(
          ref,
          {
            name: c.name.trim().slice(0, 80),
            iconName: c.iconName.slice(0, 63),
            colorInt: c.colorInt | 0,
            transactionType: c.transactionType,
            sortOrder: Math.max(0, Math.trunc(c.sortOrder)),
            updatedAt: restoredCategoryRevision(c.updatedAt, Date.now(), existingUpdatedAt),
            id: c.id,
          },
          { merge: true },
        );
      }
      await batch.commit();
    }

    await faultHooks?.afterCategories?.();

    // Compare each bounded batch before writing so replay spends write quota on
    // incomplete rows. Merge has no ledger fence or durable cursor.
    for (const chunk of chunkByCategory(backup.expenses, RESTORE_BATCH_CHUNK_SIZE)) {
      const proposed = chunk.map(e => ({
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
      const current = await readStoredExpenses(db, expectedUid, proposed.map(row => row.id));
      const remaining = proposed.filter(row => !matchesRestoredExpense(current.get(row.id), row, true));
      if (!remaining.length) continue;
      await commitRestoredExpenses(db, expectedUid, remaining);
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
    await setDoc(prefRef, synced, { merge: true });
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
