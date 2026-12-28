import { fromMinorUnits, toMinorUnits } from '@/utils/money';
import { restoredCategoryRevision, writablePreferencesRevision } from '@/services/backupFormat';
import { categoryBudgetRepository, type CategoryBudget } from '@/services/categoryBudgets';
import { recurringRepository } from '@/services/recurringRepository';
import { assertReceiptIdentities, type RecurringBackupSection } from '@/services/recurringBackupSection';
import {
  collection,
  deleteField,
  doc,
  getCountFromServer,
  getDocFromServer,
  getDocsFromServer,
  runTransaction,
  writeBatch,
  type Firestore,
} from 'firebase/firestore';
import { getFirebaseFirestore } from '@/services/firebase';
import { useAuthStore } from '@/services/authStore';
import { chunkByBudgetCheck } from '@/utils/restoreBatches';
import { usePreferencesStore } from '@/services/preferencesStore';
import { sanitizeSyncedPreferences } from '@/services/preferencesSync';
import { beginCriticalOperation } from '@/services/staleBuild';
import {
  CATEGORIES_COLLECTION,
  CATEGORY_BUDGETS_COLLECTION,
  EXPENSES_COLLECTION,
  META_COLLECTION,
  PREFERENCES_DOC,
  RESTORE_OPERATION_DOC,
  SETTINGS_COLLECTION,
} from '@/repositories/firestorePaths';
import type { Category, Expense, SyncedPreferences } from '@/models/types';
import type {
  AusgegebenBackup,
  BackupCategory,
  BackupExpense,
} from '@/services/backupFormat';
import { RESTORE_BATCH_CHUNK_SIZE, SNAPSHOT_CHUNK_SIZE } from '@/services/restoreLimits';
import { assertSnapshotSourceCounts, captureSafetySnapshot, createSafetySnapshot, deleteSafetySnapshot, readCaptureBaseline, readRollbackSettings, readSafetySnapshot } from '@/services/backupSnapshot';
import { matchesRestoredExpense, readStoredExpenses, storedExpenseRevision } from '@/services/restoreExpenseBatch';
import { reconcileRestoreExpenses } from '@/services/restoreExpenseCheckpoint';
import {
  RECOVERY_LEASE_DURATION_MS,
  RECOVERY_QUOTA_ERROR,
  isRestoreQuotaError,
  CAPTURING_SNAPSHOT,
  canCancelSnapshotCapture,
  cancelSnapshotCapture,
  acquireRecoveryLease,
  dismissRestoreJournal,
  getRestoreOperation,
  restoreFenceUpdatePayload,
  recordRestoreFailure,
  type CaptureCheckpoint,
  type ExpenseCheckpoint,
  setRestoreOperation,
  verifyAndRenewRecoveryLease,
  type RestoreFence,
} from '@/services/restoreOperation';

async function finishRestore(
  db: Firestore,
  userId: string,
  terminal: RestoreOperationDoc,
  preferences: SyncedPreferences | null,
): Promise<SyncedPreferences | null> {
  const operationRef = doc(db, 'users', userId, META_COLLECTION, RESTORE_OPERATION_DOC);
  const prefRef = doc(db, 'users', userId, SETTINGS_COLLECTION, PREFERENCES_DOC);
  return runTransaction(db, async (transaction) => {
    const current = (await transaction.get(operationRef)).data() as RestoreOperationDoc | undefined;
    const completing = terminal.phase === 'COMPLETED';
    const expectedPhase = completing ? 'VERIFYING' : 'ROLLING_BACK';
    if (current?.operationId !== terminal.operationId || current.phase !== expectedPhase ||
        current.progress?.leaseHolder !== terminal.progress?.leaseHolder ||
        current.progress?.fencingToken !== terminal.progress?.fencingToken) {
      throw new Error('LEASE_LOST');
    }
    const live = await transaction.get(prefRef);
    const now = Date.now();
    let restored: SyncedPreferences | null = null;
    if (preferences) {
      const baseRevision = completing ? preferences.updatedAt - 1 : preferences.updatedAt;
      const updatedAt = writablePreferencesRevision(baseRevision, live.data()?.updatedAt, now);
      if (updatedAt === null) throw new Error('PREFERENCES_REVISION_UNWRITABLE');
      restored = {
        ...preferences,
        monthlyBudget: typeof preferences.monthlyBudget === 'number'
          ? fromMinorUnits(toMinorUnits(preferences.monthlyBudget))
          : null,
        updatedAt,
      };
      transaction.set(prefRef, restored);
    } else if (live.exists()) {
      transaction.delete(prefRef);
    }
    transaction.set(operationRef, {
      ...terminal,
      ...(current.expenseCheckpoint ? { expenseCheckpoint: current.expenseCheckpoint } : {}),
      updatedAt: Math.max(now, current.updatedAt + 1, terminal.updatedAt),
      progress: { ...terminal.progress, leaseExpiresAt: now + RECOVERY_LEASE_DURATION_MS },
    });
    return restored;
  });
}

// The safety snapshot, the operation document and the recovery lease live in their own
// modules; re-exported here so existing imports from this module keep working.
export { RESTORE_BATCH_CHUNK_SIZE, SNAPSHOT_CHUNK_SIZE };
export { createSafetySnapshot, deleteSafetySnapshot, readSafetySnapshot };
export {
  RECOVERY_LEASE_DURATION_MS,
  acquireRecoveryLease,
  dismissRestoreJournal,
  getRestoreOperation,
  setRestoreOperation,
  verifyAndRenewRecoveryLease,
};


export type RestorePhase =
  | 'PREPARING'
  | 'SNAPSHOT_READY'
  | 'APPLYING'
  | 'VERIFYING'
  | 'COMPLETED'
  | 'ROLLING_BACK'
  | 'ROLLED_BACK'
  | 'FAILED_RECOVERABLE';

export interface PlannedCounts {
  backupExpenseCount: number;
  backupCategoryCount: number;
  expensesToUpsertCount: number;
  expensesToDeleteCount: number;
  categoriesToUpsertCount: number;
  categoriesPreservedCount: number;
}

export interface ReplacePlan {
  expensesToUpsert: BackupExpense[];
  expenseIdsToDelete: string[];
  categoriesToUpsert: BackupCategory[];
  categoryIdsToPreserve: string[];
  preferencesToUpdate: SyncedPreferences;
  conflicts: string[];
  counts: PlannedCounts;
}

export interface RestoreJournalProgress {
  step?: 'capturing_snapshot' | 'categories' | 'expenses_upsert' | 'expenses_delete' | 'preferences';
  batchIndex?: number;
  totalBatches?: number;
  lastProcessedId?: string;
  leaseHolder?: string;
  leaseExpiresAt?: number;
  fencingToken?: number;
}

export type SnapshotMeta = {
  chunkCount: number;
  totalExpenses: number;
  totalCategories: number;
  receiptChunkCount?: number;
  totalReceipts?: number;
};

export interface RestoreOperationDoc {
  operationId: string;
  ownerUid: string;
  mode: 'replace';
  backupFingerprint: string;
  phase: RestorePhase;
  createdAt: number;
  updatedAt: number;
  plannedCounts?: PlannedCounts;
  progress?: RestoreJournalProgress;
  snapshotMeta?: SnapshotMeta;
  expenseCheckpoint?: ExpenseCheckpoint;
  captureCheckpoint?: CaptureCheckpoint;
  dismissed?: true;
  error?: string;
  failedFromPhase?: RestorePhase;
  initiatorPlatform?: 'web' | 'android';
}

export interface ReplaceFaultHooks {
  beforeIo?: (kind: 'read' | 'write' | 'delete', checkpoint: string, units?: number) => void | Promise<void>;
  onExpenseRead?: (documents: number) => void;
  beforeCapturePage?: (stage: CaptureCheckpoint['stage'], afterId?: string) => void | Promise<void>;
  afterCapturePage?: (checkpoint: CaptureCheckpoint) => void | Promise<void>;
  beforeExpenseCommit?: (cost: { writes: number; deletes: number }) => void | Promise<void>;
  afterExpenseCommit?: (checkpoint: ExpenseCheckpoint) => void | Promise<void>;
  failAfterSnapshot?: boolean;
  failAfterCategoryBatch?: number;
  failAfterExpenseUpsertBatch?: number;
  failAfterExpenseDeleteBatch?: number;
  failBeforePreferences?: boolean;
  failDuringVerification?: boolean;
  failDuringRollback?: boolean;
}

export interface ReplaceExecutionResult {
  success: boolean;
  operationId: string;
  plan: ReplacePlan;
  phase: RestorePhase;
}

// In-process single-flight lock per UID to prevent rapid double-clicks
const activeOperationsByUid = new Set<string>();

function restoredExpenseFields(expense: Pick<Expense, 'id' | 'amount' | 'dateMillis' | 'categoryId' | 'note' | 'transactionType'>) {
  return {
    amount: Math.round(expense.amount * 100) / 100,
    dateMillis: Math.trunc(expense.dateMillis),
    categoryId: expense.categoryId,
    note: expense.note.slice(0, 2000),
    transactionType: expense.transactionType,
    id: expense.id,
  };
}

function restoredCategoryFields(category: BackupCategory) {
  return {
    name: category.name.trim().slice(0, 80),
    iconName: category.iconName.slice(0, 63),
    colorInt: category.colorInt | 0,
    transactionType: category.transactionType,
    sortOrder: Math.max(0, Math.trunc(category.sortOrder)),
    id: category.id,
  };
}

/**
 * Legacy fingerprint calculation retained for backwards compatibility with in-flight operations.
 */
export async function computeLegacyBackupFingerprint(backup: AusgegebenBackup): Promise<string> {
  const canonicalExpenses = [...backup.expenses]
    .map((e) => `${e.id},${e.amount},${e.dateMillis},${e.categoryId},${e.transactionType}`)
    .sort()
    .join(';');
  const canonicalCategories = [...backup.categories]
    .map((c) => `${c.id},${c.name},${c.transactionType}`)
    .sort()
    .join(';');
  const canonicalPrefs = `${backup.preferences.currency},${backup.preferences.monthlyBudget ?? 'null'},${backup.preferences.locale ?? ''},${backup.preferences.themeMode ?? ''}`;
  const budgetPart = backup.schemaVersion >= 2 ? ':' + JSON.stringify([...(backup.categoryBudgets ?? [])].sort((a,b) => a.categoryId < b.categoryId ? -1 : a.categoryId > b.categoryId ? 1 : 0).map(b => [b.categoryId, toMinorUnits(b.monthlyLimit), b.warningThresholdPercent])) : '';
  const recurringPart = backup.schemaVersion >= 3 && backup.recurring ? ':' + JSON.stringify([
    [...(backup.recurring.templates ?? [])].sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0).map(t => [
      t.id,
      toMinorUnits(t.amount),
      t.categoryId,
      t.note,
      t.transactionType,
      t.frequency,
      t.interval,
      t.startDate,
      t.endDate,
      t.timeZone,
      t.enabled,
      t.nextIndex,
      t.nextDate,
      t.createdAt,
      t.updatedAt,
    ]),
    [...(backup.recurring.receipts ?? [])].sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0).map(r => [
      r.id,
      r.templateId,
      r.scheduledDate,
      r.expenseId,
      r.createdAt,
    ]),
  ]) : '';
  const raw = `v${backup.schemaVersion}:${backup.exportedAt}:${canonicalExpenses}:${canonicalCategories}:${canonicalPrefs}${budgetPart}${recurringPart}`;

  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const msgBuffer = new TextEncoder().encode(raw);
    const hashBuffer = await crypto.subtle.digest('SHA-256', msgBuffer);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  let hash = 0;
  for (let i = 0; i < raw.length; i++) {
    hash = (hash << 5) - hash + raw.charCodeAt(i);
    hash |= 0;
  }
  return Math.abs(hash).toString(16).padStart(64, '0');
}

/**
 * Computes a deterministic canonical SHA-256 fingerprint covering all fields of a backup.
 */
export async function computeBackupFingerprint(backup: AusgegebenBackup): Promise<string> {
  const codeUnitCompare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const canonicalExpenses = [...backup.expenses]
    .map((e) => `${e.id},${toMinorUnits(e.amount)},${e.dateMillis},${e.categoryId},${e.note},${e.transactionType}`)
    .sort(codeUnitCompare)
    .join(';');
  const canonicalCategories = [...backup.categories]
    .map((c) => `${c.id},${c.name},${c.iconName},${c.colorInt},${c.transactionType},${c.sortOrder}`)
    .sort(codeUnitCompare)
    .join(';');
  const monthlyBudgetVal = backup.preferences.monthlyBudget !== undefined && backup.preferences.monthlyBudget !== null
    ? String(toMinorUnits(backup.preferences.monthlyBudget))
    : 'null';
  const localeVal = backup.preferences.locale || 'en';
  const themeModeVal = backup.preferences.themeMode || 'system';
  const canonicalPrefs = `${backup.preferences.currency},${monthlyBudgetVal},${localeVal},${themeModeVal},${backup.preferences.dailyReminder ?? false},${backup.preferences.reminderHour ?? 0},${backup.preferences.reminderMinute ?? 0},${backup.preferences.analyticsPeriod ?? ''}`;
  const budgetPart = backup.schemaVersion >= 2 ? ':' + [...(backup.categoryBudgets ?? [])]
    .sort((a, b) => codeUnitCompare(a.categoryId, b.categoryId))
    .map((b) => `${b.categoryId},${toMinorUnits(b.monthlyLimit)},${b.warningThresholdPercent}`)
    .join(';') : '';
  const recurringPart = backup.schemaVersion >= 3 && backup.recurring ? (() => {
    const templates = [...(backup.recurring.templates ?? [])]
      .sort((a, b) => codeUnitCompare(a.id, b.id))
      .map((t) => `${t.id},${toMinorUnits(t.amount)},${t.categoryId},${t.note},${t.transactionType},${t.frequency},${t.interval},${t.startDate},${t.endDate ?? ''},${t.timeZone},${t.enabled},${t.nextIndex},${t.nextDate ?? ''},${t.createdAt},${t.updatedAt}`)
      .join(';');
    const receipts = [...(backup.recurring.receipts ?? [])]
      .sort((a, b) => codeUnitCompare(a.id, b.id))
      .map((r) => `${r.id},${r.templateId},${r.scheduledDate},${r.expenseId},${r.createdAt}`)
      .join(';');
    return `:templates:${templates}:receipts:${receipts}`;
  })() : '';
  const raw = `v${backup.schemaVersion}:${backup.exportedAt}:${canonicalExpenses}:${canonicalCategories}:${canonicalPrefs}${budgetPart}${recurringPart}`;

  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const msgBuffer = new TextEncoder().encode(raw);
    const hashBuffer = await crypto.subtle.digest('SHA-256', msgBuffer);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  // Fallback for simple testing environments without subtle crypto
  let hash = 0;
  for (let i = 0; i < raw.length; i++) {
    hash = (hash << 5) - hash + raw.charCodeAt(i);
    hash |= 0;
  }
  return Math.abs(hash).toString(16).padStart(64, '0');
}

/**
 * Pure, side-effect free mutation planner for replacing current account data with a backup.
 */
export function planReplace(params: {
  currentExpenses: Expense[];
  currentCategories: Category[];
  currentPreferences: SyncedPreferences | null;
  backup: AusgegebenBackup;
}): ReplacePlan {
  const { currentExpenses, currentCategories, currentPreferences, backup } = params;
  const conflicts: string[] = [];

  if (backup.schemaVersion !== 1 && backup.schemaVersion !== 2 && backup.schemaVersion !== 3) {
    conflicts.push(`UNSUPPORTED_SCHEMA_VERSION: ${backup.schemaVersion}`);
  }

  const currentCatMap = new Map<string, Category>(currentCategories.map((c) => [c.id, c]));
  const backupCatMap = new Map<string, BackupCategory>(backup.categories.map((c) => [c.id, c]));

  // Check category type compatibility and active migration/deletion state
  for (const c of backup.categories) {
    const existing = currentCatMap.get(c.id);
    if (existing && existing.transactionType !== c.transactionType) {
      conflicts.push(`CATEGORY_TYPE_CONFLICT: ${c.id} (${existing.transactionType} vs ${c.transactionType})`);
    }
    if (existing && (existing.migrationState === 'migrating' || existing.deletionState === 'deleting')) {
      conflicts.push(`CATEGORY_BUSY: ${c.id}`);
    }
  }

  // Check foreign key references from backup expenses
  for (const e of backup.expenses) {
    if (e.categoryId !== '0' && !backupCatMap.has(e.categoryId) && !currentCatMap.has(e.categoryId)) {
      conflicts.push(`CATEGORY_ORPHAN_REFERENCE: Expense ${e.id} references non-existent category ${e.categoryId}`);
    }
  }

  // Check foreign key references from backup recurring templates
  if (backup.schemaVersion === 3 && backup.recurring) {
    for (const t of backup.recurring.templates) {
      if (!backupCatMap.has(t.categoryId) && !currentCatMap.has(t.categoryId)) {
        conflicts.push(`CATEGORY_ORPHAN_REFERENCE: Recurring template ${t.id} references non-existent category ${t.categoryId}`);
      }
    }
  }

  // Expenses to upsert: all backup expenses
  const expensesToUpsert = backup.expenses;

  // Stale expenses to delete: current expenses whose IDs are not in the backup
  const backupExpenseIds = new Set(backup.expenses.map((e) => e.id));
  const expenseIdsToDelete = currentExpenses
    .filter((e) => !backupExpenseIds.has(e.id))
    .map((e) => e.id);

  // Categories to upsert: all backup categories
  const categoriesToUpsert = backup.categories;

  // Unrelated categories preserved: current categories not present in backup
  const categoryIdsToPreserve = currentCategories
    .filter((c) => !backupCatMap.has(c.id))
    .map((c) => c.id);

  // Preferences update (AUD-005): the write is the last step of a replace and the rules
  // require its revision to beat the stored document inside their five-minute window. Plan
  // nothing when no such revision exists yet — the plan is computed before any write.
  const newTimestamp = writablePreferencesRevision(
    backup.preferences.preferencesUpdatedAt,
    currentPreferences?.updatedAt,
  );
  if (newTimestamp === null) {
    conflicts.push('PREFERENCES_REVISION_UNWRITABLE');
  }
  const preferencesToUpdate: SyncedPreferences = sanitizeSyncedPreferences({
    currency: backup.preferences.currency,
    locale: backup.preferences.locale ?? currentPreferences?.locale ?? 'en',
    themeMode: (backup.preferences.themeMode as SyncedPreferences['themeMode']) ?? currentPreferences?.themeMode ?? 'system',
    dailyReminder: currentPreferences?.dailyReminder ?? true,
    onboardingComplete: currentPreferences?.onboardingComplete ?? true,
    reminderHour: currentPreferences?.reminderHour ?? 19,
    reminderMinute: currentPreferences?.reminderMinute ?? 0,
    analyticsPeriod: currentPreferences?.analyticsPeriod ?? 'this_month',
    // Unreachable as a value: a null revision pushes a conflict, and the caller refuses the
    // plan before any write (see the conflicts check in executeReplace).
    updatedAt: newTimestamp ?? 0,
    monthlyBudget: backup.preferences.monthlyBudget !== undefined ? backup.preferences.monthlyBudget : (currentPreferences?.monthlyBudget ?? null),
  });

  return {
    expensesToUpsert,
    expenseIdsToDelete,
    categoriesToUpsert,
    categoryIdsToPreserve,
    preferencesToUpdate,
    conflicts,
    counts: {
      backupExpenseCount: backup.expenses.length,
      backupCategoryCount: backup.categories.length,
      expensesToUpsertCount: expensesToUpsert.length,
      expensesToDeleteCount: expenseIdsToDelete.length,
      categoriesToUpsertCount: categoriesToUpsert.length,
      categoriesPreservedCount: categoryIdsToPreserve.length,
    },
  };
}

/**
 * Executes a full destructive replace operation with safety architecture.
 */
export async function executeReplace(
  backup: AusgegebenBackup,
  expectedUid: string,
  faultHooks?: ReplaceFaultHooks,
  isResume = false,
  resumeOperation?: RestoreOperationDoc,
): Promise<ReplaceExecutionResult> {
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

  // Refuse mismatched recurring receipts before a lease, snapshot or write exists.
  if (backup.schemaVersion === 3 && backup.recurring) {
    await assertReceiptIdentities(backup.recurring.receipts);
  }

  // 1. In-process mutex check
  if (activeOperationsByUid.has(expectedUid)) {
    throw new Error('RESTORE_OPERATION_ALREADY_IN_PROGRESS');
  }
  activeOperationsByUid.add(expectedUid);
  const releaseCritical = beginCriticalOperation();

  const currentTabId = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `tab_${Date.now()}_${Math.random()}`;
  let currentPhase: RestorePhase = 'PREPARING';
  let operationId = '';
  let fencingToken = 1;
  let snapshotMeta: SnapshotMeta | undefined = undefined;
  let initialCreatedAt = Date.now();
  let preparingWritten = false;
  let lastOpUpdatedAt = 0;
  const nextOpUpdatedAt = () => {
    const candidate = Math.max(Date.now(), lastOpUpdatedAt + 1);
    lastOpUpdatedAt = candidate;
    return candidate;
  };
  const makeFence = (step: string, batchIndex?: number): RestoreFence => ({
    holderId: currentTabId,
    fencingToken,
    nextUpdatedAt: nextOpUpdatedAt,
    step,
    batchIndex,
  });

  try {
    const fingerprint = await computeBackupFingerprint(backup);
    // Claim before reading any ledger state. Ordinary writes are paused while
    // this capture lease is live, then the durable checkpoint holds the same view.
    const claimed = await acquireRecoveryLease(db, expectedUid, currentTabId, isResume, {
      phase: 'PREPARING',
      platform: 'web',
      fingerprint,
      legacyFingerprint: isResume ? await computeLegacyBackupFingerprint(backup) : undefined,
      operationId: resumeOperation?.operationId,
    });
    preparingWritten = true;
    fencingToken = claimed.progress!.fencingToken!;
    operationId = claimed.operationId;
    lastOpUpdatedAt = claimed.updatedAt;
    initialCreatedAt = claimed.createdAt;
    snapshotMeta = claimed.snapshotMeta;

    const capturedIds = !snapshotMeta && !claimed.captureCheckpoint ? [] as string[] : undefined;
    let currentCategories: Category[];
    let currentPrefs: SyncedPreferences | null;
    try {
      if (!snapshotMeta) await faultHooks?.beforeIo?.('read', 'capture-ledger');
      if (claimed.captureCheckpoint) {
        const baseline = await readCaptureBaseline(expectedUid, operationId);
        currentCategories = baseline.categories;
        currentPrefs = baseline.preferences;
      } else {
        const catSnap = await getDocsFromServer(collection(db, 'users', expectedUid, CATEGORIES_COLLECTION));
        if (catSnap.metadata.hasPendingWrites) throw new Error('SNAPSHOT_SOURCE_PENDING_WRITES');
        currentCategories = catSnap.docs.map((d) => {
          const data = d.data();
          const { name, iconName, colorInt, sortOrder, transactionType } = data;
          if (typeof name !== 'string' || name !== name.trim() || !name || name.length > 80 ||
            typeof iconName !== 'string' || !iconName.trim() || iconName.length > 63 ||
            typeof colorInt !== 'number' || (colorInt | 0) !== colorInt ||
            typeof sortOrder !== 'number' || !Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder >= 10_000 ||
            (transactionType !== 'expense' && transactionType !== 'income' && transactionType !== 'transfer') ||
            data.deletionState === 'deleting' || data.migrationState === 'migrating' ||
            !d.id.trim() || d.id.length >= 64) {
            throw new Error(`SNAPSHOT_UNSUPPORTED_CATEGORY: ${d.id}`);
          }
          return {
            id: d.id,
            name, iconName, colorInt, transactionType, sortOrder,
            updatedAt: storedExpenseRevision(data.updatedAt) ?? undefined,
            migrationState: data.migrationState === 'migrating' ? 'migrating' : undefined,
            pendingTransactionType:
              data.pendingTransactionType === 'expense' ||
              data.pendingTransactionType === 'income' ||
              data.pendingTransactionType === 'transfer'
                ? data.pendingTransactionType
                : undefined,
            deletionState: data.deletionState === 'deleting' ? 'deleting' : undefined,
          };
        });

        const prefSnap = await getDocFromServer(doc(db, 'users', expectedUid, SETTINGS_COLLECTION, PREFERENCES_DOC));
        if (prefSnap.metadata.hasPendingWrites) throw new Error('SNAPSHOT_SOURCE_PENDING_WRITES');
        currentPrefs = prefSnap.exists()
          ? (prefSnap.data() as SyncedPreferences)
          : null;
      }
    } catch (err: unknown) {
      if (isRestoreQuotaError(err)) throw err;
      if (err instanceof Error && err.message.startsWith('SNAPSHOT_UNSUPPORTED_')) throw err;
      throw new Error(`AUTHORITATIVE_SERVER_READ_REQUIRED: ${err instanceof Error ? err.message : String(err)}`);
    }

    // 4. Compute mutation plan
    const plan = planReplace({
      currentExpenses: [],
      currentCategories,
      currentPreferences: currentPrefs,
      backup,
    });

    if (plan.conflicts.length > 0) {
      throw new Error(`REPLACE_PLAN_CONFLICTS: ${plan.conflicts.join('; ')}`);
    }

    if (!snapshotMeta) {
      await faultHooks?.beforeIo?.('write', 'capture-snapshot');
      snapshotMeta = await captureSafetySnapshot(claimed, currentCategories, currentPrefs, async () => ({
        budgets: await categoryBudgetRepository.getAll(expectedUid, true),
        templates: await recurringRepository.getAll(expectedUid, true),
      }), () => makeFence(CAPTURING_SNAPSHOT), faultHooks, capturedIds);
    } else if (!claimed.expenseCheckpoint) {
      await assertSnapshotSourceCounts(expectedUid, snapshotMeta);
    }
    if (capturedIds) {
      const targetIds = new Set(backup.expenses.map(row => row.id));
      plan.expenseIdsToDelete = capturedIds.filter(id => !targetIds.has(id));
      plan.counts.expensesToDeleteCount = plan.expenseIdsToDelete.length;
    }
    const { captureCheckpoint: _capture, ...withoutCapture } = claimed;
    const initialOp = { ...withoutCapture, plannedCounts: plan.counts };

    if (faultHooks?.failAfterSnapshot) {
      throw new Error('FAULT_INJECTED_AFTER_SNAPSHOT');
    }

    // 7. Advance journal: SNAPSHOT_READY
    currentPhase = 'SNAPSHOT_READY';
    await setRestoreOperation(expectedUid, {
      ...initialOp,
      phase: 'SNAPSHOT_READY',
      updatedAt: nextOpUpdatedAt(),
      snapshotMeta,
      progress: {
        leaseHolder: currentTabId,
        leaseExpiresAt: Date.now() + RECOVERY_LEASE_DURATION_MS,
        fencingToken,
      },
    });

    // 8. Advance journal: APPLYING
    currentPhase = 'APPLYING';
    await setRestoreOperation(expectedUid, {
      ...initialOp,
      phase: 'APPLYING',
      updatedAt: nextOpUpdatedAt(),
      snapshotMeta,
      progress: {
        leaseHolder: currentTabId,
        leaseExpiresAt: Date.now() + RECOVERY_LEASE_DURATION_MS,
        fencingToken,
        step: 'categories',
        batchIndex: 0,
      },
    });

    // 9. Apply categories in batches of RESTORE_BATCH_CHUNK_SIZE, budgeted by document
    // access: a non-expense category costs the rules one `existsAfter(categoryBudgets/{id})`
    // call per batch (AUD-001). The journal update in the same batch costs none.
    await verifyAndRenewRecoveryLease(db, expectedUid, currentTabId, fencingToken);
    const currentCatsById = new Map(currentCategories.map((c) => [c.id, c]));
    let categoryBatchIndex = 0;
    for (const chunk of chunkByBudgetCheck(
      plan.categoriesToUpsert,
      RESTORE_BATCH_CHUNK_SIZE,
      undefined,
      (c) => c.transactionType !== 'expense',
    )) {
      const batch = writeBatch(db);
      for (const c of chunk) {
        const ref = doc(db, 'users', expectedUid, CATEGORIES_COLLECTION, c.id);
        const existingUpdatedAt = currentCatsById.get(c.id)?.updatedAt;
        batch.set(
          ref,
          {
            ...restoredCategoryFields(c),
            updatedAt: restoredCategoryRevision(c.updatedAt, Date.now(), existingUpdatedAt),
          },
          { merge: true },
        );
      }
      batch.update(
        doc(db, 'users', expectedUid, META_COLLECTION, RESTORE_OPERATION_DOC),
        restoreFenceUpdatePayload(makeFence('categories', categoryBatchIndex)),
      );
      await batch.commit();
      categoryBatchIndex++;

      if (faultHooks?.failAfterCategoryBatch === categoryBatchIndex) {
        throw new Error('FAULT_INJECTED_AFTER_CATEGORY_BATCH');
      }
    }

    // The sealed ledger is stable across page reads and lease takeovers. Receipt
    // of an acknowledgement is unnecessary to resume after an atomic checkpoint.
    await verifyAndRenewRecoveryLease(db, expectedUid, currentTabId, fencingToken);
    const expenseTargets = plan.expensesToUpsert.map(e => ({
      id: e.id, categoryId: e.categoryId, payload: { ...restoredExpenseFields(e), deleted: deleteField(), deleteFence: deleteField() },
    }));
    const expenseCheckpoint = await reconcileRestoreExpenses(
      db, expectedUid, 'replace',
      expenseTargets,
      claimed.expenseCheckpoint, makeFence, faultHooks,
      capturedIds,
    );

    // 12. Apply the optional sections before verifying and committing preferences.
    await verifyAndRenewRecoveryLease(db, expectedUid, currentTabId, fencingToken);
    if (backup.schemaVersion >= 2) {
      await faultHooks?.beforeIo?.('write', 'replace-budgets');
      await replaceBudgetCollection(expectedUid, backup.categoryBudgets ?? [], makeFence('budgets'));
    }
    if (backup.schemaVersion === 3 && backup.recurring) {
      await faultHooks?.beforeIo?.('write', 'replace-recurring');
      await replaceRecurringCollection(expectedUid, backup.recurring, makeFence('recurring'), true);
    }
    if (faultHooks?.failBeforePreferences) {
      throw new Error('FAULT_INJECTED_BEFORE_PREFERENCES');
    }
    // 13. Advance journal: VERIFYING
    currentPhase = 'VERIFYING';
    await setRestoreOperation(expectedUid, {
      ...initialOp,
      phase: 'VERIFYING',
      expenseCheckpoint,
      updatedAt: nextOpUpdatedAt(),
      snapshotMeta,
      progress: {
        leaseHolder: currentTabId,
        leaseExpiresAt: Date.now() + RECOVERY_LEASE_DURATION_MS,
        fencingToken,
        step: 'preferences',
      },
    });

    if (faultHooks?.failDuringVerification) {
      throw new Error('FAULT_INJECTED_DURING_VERIFICATION');
    }
    await faultHooks?.beforeIo?.('read', 'verify-replace');

    for (const cat of plan.categoriesToUpsert) {
      const actual = (await getDocFromServer(doc(db, 'users', expectedUid, CATEGORIES_COLLECTION, cat.id))).data();
      if (!actual || Object.entries(restoredCategoryFields(cat)).some(([key, value]) => actual[key] !== value)) {
        throw new Error(`REPLACE_VERIFICATION_FAILED: category ${cat.id} payload differs`);
      }
    }

    // The expense checkpoints commit with their writes. Independently check
    // collection cardinality and a bounded payload sample from the server.
    const count = (await getCountFromServer(collection(db, 'users', expectedUid, EXPENSES_COLLECTION))).data().count;
    if (count !== expenseTargets.length) {
      throw new Error(`REPLACE_VERIFICATION_FAILED: expense count ${count}, expected ${expenseTargets.length}`);
    }
    const ordered = [...expenseTargets].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const sampleSize = Math.min(10, ordered.length);
    const sample = sampleSize <= 1 ? ordered : Array.from({ length: sampleSize }, (_, index) =>
      ordered[Math.floor(index * (ordered.length - 1) / (sampleSize - 1))]);
    const actual = await readStoredExpenses(db, expectedUid, sample.map(row => row.id));
    for (const target of sample) {
      if (!matchesRestoredExpense(actual.get(target.id), target, true)) {
        throw new Error(`REPLACE_VERIFICATION_FAILED: expense ${target.id} payload differs`);
      }
    }

    // Commit preferences only with the terminal journal transition.
    const { progress: _compProg, ...compBase } = initialOp;
    await verifyAndRenewRecoveryLease(db, expectedUid, currentTabId, fencingToken);
    await faultHooks?.beforeIo?.('write', 'complete-replace');
    const committedPreferences = await finishRestore(db, expectedUid, {
      ...compBase,
      phase: 'COMPLETED',
      updatedAt: nextOpUpdatedAt(),
      snapshotMeta,
      // Terminal writes keep the lease progress: the rules fence terminal transitions
      // while a lease is active, and a stripped progress map would both fail the fence
      // and reopen the zombie-completion hole.
      progress: {
        leaseHolder: currentTabId,
        leaseExpiresAt: Date.now() + RECOVERY_LEASE_DURATION_MS,
        fencingToken,
      },
    }, plan.preferencesToUpdate);
    currentPhase = 'COMPLETED';
    if (committedPreferences) usePreferencesStore.getState().applySyncedPreferences(committedPreferences);

    // Notify application of changes
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('ausgegeben:data-changed'));
    }

    return {
      success: true,
      operationId,
      plan,
      phase: 'COMPLETED',
    };
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    // Once PREPARING has been written (or a snapshot exists), any failure before COMPLETED
    // must journal FAILED_RECOVERABLE with leaseExpiresAt: 0 so the 60s lease is released
    // immediately instead of stranding retries (N-04).
    if (currentPhase !== 'COMPLETED' && (preparingWritten || currentPhase !== 'PREPARING' || snapshotMeta)) {
      // The size preflight runs before any snapshot or ledger write. There is
      // nothing to recover, so let the user start over with another backup.
      const preflightRejected = currentPhase === 'PREPARING' && !snapshotMeta &&
        (errorMsg === 'SNAPSHOT_TOO_LARGE' || errorMsg.startsWith('REPLACE_PLAN_CONFLICTS:') ||
          errorMsg.startsWith('SNAPSHOT_UNSUPPORTED_') || errorMsg.startsWith('SNAPSHOT_SOURCE_COUNT_MISMATCH:'));
      try {
        await faultHooks?.beforeIo?.('write', 'record-replace-failure');
        await recordRestoreFailure(db, {
          operationId,
          ownerUid: expectedUid,
          mode: 'replace',
          backupFingerprint: await computeBackupFingerprint(backup),
          phase: preflightRejected ? 'ROLLED_BACK' : 'FAILED_RECOVERABLE',
          createdAt: initialCreatedAt,
          updatedAt: nextOpUpdatedAt(),
          ...(snapshotMeta ? { snapshotMeta } : {}),
          error: isRestoreQuotaError(err) ? RECOVERY_QUOTA_ERROR : errorMsg.slice(0, 500),
          failedFromPhase: currentPhase,
          initiatorPlatform: 'web',
          progress: {
            leaseHolder: currentTabId,
            leaseExpiresAt: preflightRejected ? Date.now() + RECOVERY_LEASE_DURATION_MS : 0,
            fencingToken,
            ...(currentPhase === 'PREPARING' ? { step: CAPTURING_SNAPSHOT } : {}),
          },
        });
      } catch (err2) {
        console.error('Failed to record FAILED_RECOVERABLE phase in restoreOperation:', err2);
      }
    }
    throw err;
  } finally {
    releaseCritical();
    activeOperationsByUid.delete(expectedUid);
  }
}

/**
 * Resumes an interrupted replace operation.
 */
export async function resumeReplace(
  operation: RestoreOperationDoc,
  backup: AusgegebenBackup,
  expectedUid: string,
  faultHooks?: ReplaceFaultHooks,
): Promise<ReplaceExecutionResult> {
  if (operation.ownerUid !== expectedUid) {
    throw new Error('AUTH_ACCOUNT_CHANGED');
  }

  const currentFp = await computeBackupFingerprint(backup);
  const legacyFp = await computeLegacyBackupFingerprint(backup);
  if (currentFp !== operation.backupFingerprint && legacyFp !== operation.backupFingerprint) {
    throw new Error('FINGERPRINT_MISMATCH: Selected backup does not match the unfinished operation');
  }

  // Resuming reconciles the authoritative state against the same backup.
  return executeReplace(backup, expectedUid, faultHooks, true, operation);
}

/**
 * Rolls back an unfinished or failed replace operation using the pre-restore snapshot.
 */
export async function rollbackReplace(
  operation: RestoreOperationDoc,
  expectedUid: string,
  faultHooks?: ReplaceFaultHooks,
): Promise<void> {
  const user = useAuthStore.getState().user;
  if (!user || user.uid !== expectedUid) {
    throw new Error('AUTH_ACCOUNT_CHANGED');
  }

  const db = getFirebaseFirestore();
  if (!db) throw new Error('FIRESTORE_UNAVAILABLE');

  if (operation.ownerUid !== expectedUid) throw new Error('AUTH_ACCOUNT_CHANGED');

  if (activeOperationsByUid.has(expectedUid)) {
    throw new Error('RESTORE_OPERATION_ALREADY_IN_PROGRESS');
  }
  activeOperationsByUid.add(expectedUid);
  const releaseCritical = beginCriticalOperation();
  const currentTabId = crypto.randomUUID();
  let claimed: RestoreOperationDoc | undefined;
  let fencingToken = 0;
  let rollbackCommitted = false;
  let lastOpUpdatedAt = operation.updatedAt;
  const nextOpUpdatedAt = () => {
    const candidate = Math.max(Date.now(), lastOpUpdatedAt + 1);
    lastOpUpdatedAt = candidate;
    return candidate;
  };
  const makeFence = (step: string): RestoreFence => ({
    holderId: currentTabId,
    fencingToken,
    nextUpdatedAt: nextOpUpdatedAt,
    step,
  });

  try {
    if (canCancelSnapshotCapture(operation)) {
      await cancelSnapshotCapture(db, operation);
      return;
    }
    if (operation.initiatorPlatform && operation.initiatorPlatform !== 'web') {
      throw new Error('RESTORE_ORIGIN_PLATFORM_REQUIRED');
    }
    const validated: { snapshot?: Awaited<ReturnType<typeof readSafetySnapshot>> } = {};
    claimed = await acquireRecoveryLease(db, expectedUid, currentTabId, true, {
      phase: 'ROLLING_BACK', platform: 'web', fingerprint: operation.backupFingerprint,
      operationId: operation.operationId,
      async beforeRollbackClaim(previous) {
        const checkpoint = previous.expenseCheckpoint;
        if (checkpoint?.direction === 'rollback' && checkpoint.stage === 'done') return;
        await faultHooks?.beforeIo?.('read', 'rollback-snapshot');
        const snapshot = await readSafetySnapshot(expectedUid, previous.snapshotMeta);
        if (snapshot.operationId !== previous.operationId) throw new Error('SNAPSHOT_OPERATION_MISMATCH');
        if (snapshot.recurringReceipts) await assertReceiptIdentities(snapshot.recurringReceipts);
        const phase = previous.phase === 'FAILED_RECOVERABLE' ? previous.failedFromPhase : previous.phase;
        // Older active rollbacks and verification can already have changed the
        // ledger without a modern cursor. Replace writes a cursor with its first
        // expense batch, and it does not touch receipts until expenses are done.
        const legacyMutation = phase === 'ROLLING_BACK' || phase === 'VERIFYING' ||
          ['expenses_delete', 'expenses_upsert', 'preferences'].some(step => step === previous.progress?.step);
        if (previous.snapshotMeta && phase !== 'ROLLING_BACK') {
          const checkReceipts = !checkpoint && !legacyMutation ||
            (checkpoint?.direction === 'replace' && checkpoint.stage !== 'done');
          await assertSnapshotSourceCounts(expectedUid, {
            totalExpenses: !checkpoint && !legacyMutation ? snapshot.expenses.length : undefined,
            totalReceipts: checkReceipts && snapshot.recurringTemplates
              ? snapshot.recurringReceipts?.length : undefined,
          });
        }
        validated.snapshot = snapshot;
      },
    });
    const snapshot = validated.snapshot;
    operation = claimed;
    fencingToken = claimed.progress!.fencingToken!;
    lastOpUpdatedAt = claimed.updatedAt;

    if (faultHooks?.failDuringRollback) {
      throw new Error('FAULT_INJECTED_DURING_ROLLBACK');
    }

    const expensesDone = operation.expenseCheckpoint?.direction === 'rollback' && operation.expenseCheckpoint.stage === 'done';
    if (!expensesDone && !snapshot) throw new Error('RESTORE_CHECKPOINT_CHANGED');
    if (!expensesDone && snapshot) {
      // 2. Upsert snapshot categories with { merge: true } so live fields the failed
      // replace never touched (deletionState, recurringTemplateCount, migration markers)
      // survive the round trip; the snapshot does not capture them. Budgeted by document
      // access, exactly like the apply step — a rollback that cannot commit leaves the
      // account half-replaced (AUD-001).
      await verifyAndRenewRecoveryLease(db, expectedUid, currentTabId, fencingToken);
      for (const chunk of chunkByBudgetCheck(
        snapshot.categories,
        RESTORE_BATCH_CHUNK_SIZE,
        undefined,
        (c) => c.transactionType !== 'expense',
      )) {
        const batch = writeBatch(db);
        for (const c of chunk) {
          const ref = doc(db, 'users', expectedUid, CATEGORIES_COLLECTION, c.id);
          batch.set(ref, {
            name: c.name.trim().slice(0, 80),
            iconName: c.iconName.slice(0, 63),
            colorInt: c.colorInt | 0,
            transactionType: c.transactionType,
            sortOrder: Math.max(0, Math.trunc(c.sortOrder)),
            updatedAt: Date.now(),
            id: c.id,
          }, { merge: true });
        }
        batch.update(
          doc(db, 'users', expectedUid, META_COLLECTION, RESTORE_OPERATION_DOC),
          restoreFenceUpdatePayload(makeFence('rollback_categories')),
        );
        await batch.commit();
      }

      // 2a. Restore recurring collections BEFORE deleting extra categories: a failed
      // replace may have created categories with recurring templates attached, and the
      // rules refuse to stage or delete a category whose recurringTemplateCount is
      // non-zero. replaceRecurringCollection first deletes the extra templates
      // (decrementing those counters), which unblocks 2b. Snapshot templates reference
      // snapshot categories, restored in step 2.
      if (snapshot.recurringTemplates) {
        await replaceRecurringCollection(
          expectedUid,
          {
            templates: snapshot.recurringTemplates,
            receipts: snapshot.recurringReceipts ?? [],
          },
          makeFence('rollback_recurring'),
          true,
        );
      }

      // 2b. Delete extra categories that were NOT in the snapshot
      await verifyAndRenewRecoveryLease(db, expectedUid, currentTabId, fencingToken);
      const snapshotCategoryIds = new Set(snapshot.categories.map((c) => c.id));
      const currentCatSnap = await getDocsFromServer(collection(db, 'users', expectedUid, CATEGORIES_COLLECTION));
      const extraCategoryIds = currentCatSnap.docs
        .filter((d) => !snapshotCategoryIds.has(d.id))
        .map((d) => d.id);

      // Stage deletionState: 'deleting' first, matching firestore.rules. The merged document
      // keeps its stored transactionType, which is not known here, so every row is budgeted
      // as if it needs the `existsAfter(categoryBudgets/{id})` access a non-expense category
      // costs — the conservative reading (AUD-001).
      for (const chunk of chunkByBudgetCheck(
        extraCategoryIds,
        RESTORE_BATCH_CHUNK_SIZE,
        undefined,
        () => true,
      )) {
        const batch = writeBatch(db);
        for (const id of chunk) {
          batch.set(
            doc(db, 'users', expectedUid, CATEGORIES_COLLECTION, id),
            { deletionState: 'deleting', updatedAt: Date.now() },
            { merge: true },
          );
        }
        batch.update(
          doc(db, 'users', expectedUid, META_COLLECTION, RESTORE_OPERATION_DOC),
          restoreFenceUpdatePayload(makeFence('rollback_stage_category_deletions')),
        );
        await batch.commit();
      }

      // Delete extra categories and any associated budgets. A category delete spends one
      // `existsAfter(categoryBudgets/{id})` access per row (the budget delete costs none), so
      // the same per-batch budget applies (AUD-001).
      for (const chunk of chunkByBudgetCheck(
        extraCategoryIds,
        RESTORE_BATCH_CHUNK_SIZE,
        undefined,
        () => true,
      )) {
        const batch = writeBatch(db);
        for (const id of chunk) {
          batch.delete(doc(db, 'users', expectedUid, CATEGORY_BUDGETS_COLLECTION, id));
          batch.delete(doc(db, 'users', expectedUid, CATEGORIES_COLLECTION, id));
        }
        batch.update(
          doc(db, 'users', expectedUid, META_COLLECTION, RESTORE_OPERATION_DOC),
          restoreFenceUpdatePayload(makeFence('rollback_delete_categories')),
        );
        await batch.commit();
      }

      // A full overwrite removes fields added by Replace, including a stale idempotency key.
      await verifyAndRenewRecoveryLease(db, expectedUid, currentTabId, fencingToken);
      await reconcileRestoreExpenses(
        db, expectedUid, 'rollback',
        snapshot.expenses.map(e => ({
          id: e.id,
          categoryId: e.categoryId,
          payload: {
            ...restoredExpenseFields(e),
            ...(e.idempotencyKey !== undefined ? { idempotencyKey: e.idempotencyKey } : {}),
            ...(e.deleted !== undefined ? { deleted: e.deleted } : {}),
            ...(e.cloudId ? { cloudId: e.cloudId } : {}),
            ...(e.categoryCloudId != null ? { categoryCloudId: e.categoryCloudId } : {}),
            ...(e.receiptImagePath != null ? { receiptImagePath: e.receiptImagePath } : {}),
          },
        })),
        operation.expenseCheckpoint?.direction === 'rollback' ? operation.expenseCheckpoint : undefined,
        makeFence, faultHooks,
      );

    }

    if (!snapshot) await faultHooks?.beforeIo?.('read', 'rollback-snapshot-metadata');
    const settings = snapshot ?? await readRollbackSettings(expectedUid);
    if (settings.operationId !== operation.operationId) throw new Error('SNAPSHOT_OPERATION_MISMATCH');
    if (settings.categoryBudgets) {
      await replaceBudgetCollection(expectedUid, settings.categoryBudgets, makeFence('rollback_budgets'));
    }

    // Restore the preference document and advance the journal atomically.
    const { progress: _rollProg, ...rollBase } = operation;
    await verifyAndRenewRecoveryLease(db, expectedUid, currentTabId, fencingToken);
    await faultHooks?.beforeIo?.('write', 'complete-rollback');
    const restoredPrefs = await finishRestore(db, expectedUid, {
      ...rollBase,
      phase: 'ROLLED_BACK',
      updatedAt: nextOpUpdatedAt(),
      // Keep the lease progress on the terminal write: the rules fence terminal
      // transitions while a lease is active (see executeReplace).
      progress: {
        leaseHolder: currentTabId,
        leaseExpiresAt: Date.now() + RECOVERY_LEASE_DURATION_MS,
        fencingToken,
      },
    }, settings.preferences);
    rollbackCommitted = true;
    if (restoredPrefs) usePreferencesStore.getState().applySyncedPreferences(restoredPrefs);

    // Keep the terminal journal available for cleanup if quota runs out here.
    await deleteSafetySnapshot(expectedUid).catch(() => undefined);

    // Notify application
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('ausgegeben:data-changed'));
    }
  } catch (err: unknown) {
    if (!claimed || rollbackCommitted) throw err;
    const errorMsg = err instanceof Error ? err.message : String(err);
    try {
      await recordRestoreFailure(db, {
        ...operation,
        phase: 'FAILED_RECOVERABLE',
        updatedAt: nextOpUpdatedAt(),
        error: isRestoreQuotaError(err) ? RECOVERY_QUOTA_ERROR : `Rollback failed: ${errorMsg}`.slice(0, 500),
        failedFromPhase: 'ROLLING_BACK',
        progress: {
          leaseHolder: currentTabId,
          leaseExpiresAt: 0,
          fencingToken,
        },
      });
    } catch (err2) {
      console.error('Failed to record FAILED_RECOVERABLE phase during rollback:', err2);
    }
    throw err;
  } finally {
    releaseCritical();
    activeOperationsByUid.delete(expectedUid);
  }
}

/**
 * Dismisses a terminal operation and removes any remaining safety snapshot.
 */
export async function dismissCompletedOperation(userId: string): Promise<void> {
  await deleteSafetySnapshot(userId);
  await dismissRestoreJournal(userId);
}

async function replaceBudgetCollection(uid: string, budgets: CategoryBudget[], fence: RestoreFence) {
  const current = await categoryBudgetRepository.getAll(uid);
  const desired = new Set(budgets.map(b => b.categoryId));
  for (const budget of current) if (!desired.has(budget.categoryId)) {
    await categoryBudgetRepository.restore(uid, null, budget.categoryId, fence);
  }
  for (const budget of budgets) {
    await categoryBudgetRepository.restore(uid, budget, budget.categoryId, fence);
  }
}

async function replaceRecurringCollection(
  uid: string,
  section: RecurringBackupSection,
  fence: RestoreFence,
  deleteExtraReceipts = false,
) {
  const current = await recurringRepository.getAll(uid);
  const desired = new Set(section.templates.map(t => t.id));
  for (const t of current) if (!desired.has(t.id)) {
    await recurringRepository.restoreTemplate(uid, null, t.id, fence);
  }
  for (const t of section.templates) {
    await recurringRepository.restoreTemplate(uid, t, t.id, fence);
  }
  // The ledger is fenced, so both receipt operations can use one server view. Newly
  // restored receipts always belong to the keep set. Extra ones have to go: they would make
  // catch-up skip charges this restore has just removed (FIN-001).
  const sealedReceipts = deleteExtraReceipts ? await recurringRepository.getAllReceipts(uid) : undefined;
  await recurringRepository.restoreReceipts(uid, section.receipts, fence, sealedReceipts);
  if (deleteExtraReceipts) {
    await recurringRepository.deleteExtraReceipts(
      uid,
      new Set(section.receipts.map((r) => r.id)),
      fence,
      sealedReceipts,
    );
  }
}
