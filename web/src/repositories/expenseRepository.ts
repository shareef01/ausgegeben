import { CATEGORY_BUDGETS_COLLECTION } from '@/repositories/firestorePaths';
import {
  collection, doc, setDoc, deleteDoc, getDoc, getDocFromCache, getDocs, getDocsFromCache, getDocsFromServer,
  getDocFromServer, query, where, orderBy, limit,
  onSnapshot, updateDoc, getAggregateFromServer, sum, type Unsubscribe, writeBatch,
  runTransaction, deleteField, type QueryDocumentSnapshot, type Query, type DocumentData,
  documentId, startAfter,
} from 'firebase/firestore';
import { getFirebaseFirestore } from '@/services/firebase';
import { useAuthStore } from '@/services/authStore';
import { t, getLocale, localeTag } from '@/i18n';
import { CategoryValidator, isRulesWritableCategory, type WritableCategoryShape } from '@/utils/categoryValidator';
import type { Category, Expense } from '@/models/types';
import { categoryWritePayload, expenseUpdatePatch, expenseWritePayload } from '@/utils/firestorePayloads';
import { expenseDocumentId } from '@/utils/idempotency';
import { fromMinorUnits, toMinorUnits } from '@/utils/money';
import { KeyedSingleFlight } from '@/utils/keyedSingleFlight';
import {
  reconcilePendingExpenseSubmissions, type ExpenseChange, type SubmissionContent,
} from '@/services/expenseSubmissionJournal';
import { allTimeHistoryStore, type HistoryStatus } from '@/services/allTimeHistoryStore';
import { trackInFlightWrite, trackQueuedWrite } from '@/services/queuedWrites';
import { expenseRecoveryGeneration, expenseWriteFence } from '@/services/restoreOperation';
import {
  ACCOUNT_DELETION_DOC,
  CATEGORIES_COLLECTION,
  DEDUPE_DOC,
  DELETABLE_USER_COLLECTIONS,
  DELETABLE_USER_DOCS,
  EXPENSES_COLLECTION,
  META_COLLECTION,
  RESTORE_OPERATION_DOC,
} from './firestorePaths';

function uid(): string | null { return useAuthStore.getState().user?.uid ?? null; }
function now() { return Date.now(); }
function fs() { return getFirebaseFirestore(); }
function catCol(u: string) { return collection(fs()!, 'users', u, CATEGORIES_COLLECTION); }
function expCol(u: string) { return collection(fs()!, 'users', u, EXPENSES_COLLECTION); }
function catDoc(u: string, id: string) { return doc(fs()!, 'users', u, CATEGORIES_COLLECTION, id); }
function expDoc(u: string, id: string) { return doc(fs()!, 'users', u, EXPENSES_COLLECTION, id); }
function metaDoc(u: string, id: string) { return doc(fs()!, 'users', u, META_COLLECTION, id); }
/** DEL-1: the one collection-name-to-Firestore-collection-reference mapping deleteAllUserData resolves through the shared registry. */
function collectionRef(u: string, name: string) { return collection(fs()!, 'users', u, name); }

/** Thrown when Firestore rules would reject expense writes for unverified accounts. */
export class EmailNotVerifiedError extends Error {
  constructor() {
    super('EMAIL_NOT_VERIFIED');
    this.name = 'EmailNotVerifiedError';
  }
}

/**
 * A category the Firestore rules will refuse, blocking an atomic reorder batch.
 * Carries the offending names so the UI can say which row needs fixing rather than
 * repeating a generic failure the user cannot act on.
 */
export class UnwritableCategoryError extends Error {
  constructor(readonly categoryNames: string) {
    super('UNWRITABLE_CATEGORY');
    this.name = 'UnwritableCategoryError';
  }
}
export class CategoryInUseError extends Error {
  constructor() {
    super('CATEGORY_IN_USE');
    this.name = 'CategoryInUseError';
  }
}

function requireVerifiedEmail(): void {
  const user = useAuthStore.getState().user;
  if (!user) throw new Error('Not signed in');
  if (!user.emailVerified) throw new EmailNotVerifiedError();
}

export const UNCATEGORIZED_ID = '0';
const DATA_CHANGED_EVENT = 'ausgegeben:data-changed';

/**
 * Which generation of the orphan sweep has run for an account.
 *
 * Bump this when the sweep's behaviour changes and every existing account should run the
 * new one once. Gating on the *presence* of `orphansScannedAt` — which is what this
 * replaces — has already made a shipped repair permanently unrunnable: the marker was
 * set on every account that had ever cold-started, so the fix could never fire on the
 * long-lived accounts it was written for. A version costs one number and makes that
 * recoverable. Must stay identical to Android's AppRepository.ORPHAN_SCAN_VERSION.
 */
export const ORPHAN_SCAN_VERSION = 1;

/**
 * True when this account has not yet run the current generation of the sweep.
 * Absent version = a pre-versioning marker, so the current sweep has not run.
 */
export function needsOrphanScan(marker: Record<string, unknown> | undefined): boolean {
  if (!marker) return true;
  const version = marker.orphanScanVersion;
  if (typeof version === 'number') return version < ORPHAN_SCAN_VERSION;
  return true;
}

/** Match Android Int colorInts (signed 32-bit) for shared Firestore docs. */
function argb(hex: number): number {
  return hex | 0;
}

/** Same defaults as AppRepository.ensureSeeded() on Android. */
const DEFAULT_CATEGORIES: (t: (k: any) => string) => Omit<Category, 'id'>[] = (t) => [
  { name: t('catGroceries'), iconName: 'shopping_cart', colorInt: argb(0xffe86b5a), transactionType: 'expense', sortOrder: 0 },
  { name: t('catShopping'), iconName: 'shopping_bag', colorInt: argb(0xffe8a060), transactionType: 'expense', sortOrder: 1 },
  { name: t('catDining'), iconName: 'restaurant', colorInt: argb(0xffd4849a), transactionType: 'expense', sortOrder: 2 },
  { name: t('catTransport'), iconName: 'car', colorInt: argb(0xff6a9fd4), transactionType: 'expense', sortOrder: 3 },
  { name: t('catBills'), iconName: 'bolt', colorInt: argb(0xff9a8fd4), transactionType: 'expense', sortOrder: 4 },
  { name: t('catSubscriptions'), iconName: 'subscriptions', colorInt: argb(0xff5ab8aa), transactionType: 'expense', sortOrder: 5 },
  { name: t('catSalary'), iconName: 'credit_card', colorInt: argb(0xff5cb88a), transactionType: 'income', sortOrder: 0 },
  { name: t('catFreelance'), iconName: 'work', colorInt: argb(0xff6a9fd4), transactionType: 'income', sortOrder: 1 },
  { name: t('catRefunds'), iconName: 'undo', colorInt: argb(0xffb8a060), transactionType: 'income', sortOrder: 2 },
  { name: t('catTransfer'), iconName: 'swap_horiz', colorInt: argb(0xff8e8e96), transactionType: 'transfer', sortOrder: 0 },
];

const ensureSeededFlights = new KeyedSingleFlight<string>();

let allExpensesInFlight:
  | { uid: string; max: number; promise: Promise<{ items: Expense[]; truncated: boolean }> }
  | null = null;

/** Any write invalidates the scan; sign-out must not leak one account's rows into the next. */
export function invalidateAllExpensesCache() {
  allExpensesInFlight = null;
}

useAuthStore.subscribe((state, previous) => {
  if (state.user?.uid !== previous.user?.uid) invalidateAllExpensesCache();
});

/** Notify UI listeners after writes (Insights / all-time one-shot refetch). */
function emitDataChanged() {
  // Order matters: listeners refetch synchronously on this event, so the cache
  // has to be dropped first or they would be served the pre-write snapshot.
  invalidateAllExpensesCache();
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(DATA_CHANGED_EVENT));
  }
}

/** 2-decimal precision for financial data */

/**
 * SECURE: Guarantee the Uncategorized sentinel category (id '0') exists before anything
 * reassigns expenses to it. Mirrors Android's AppRepository.ensureUncategorizedCategory().
 */
async function ensureUncategorizedCategory(userId: string): Promise<void> {
  const ref = catDoc(userId, UNCATEGORIZED_ID);
  const snap = await getDoc(ref);
  if (snap.exists()) {
    if (snap.data().deletionState === 'deleting') {
      await updateDoc(ref, { deletionState: deleteField(), updatedAt: now() });
    }
    return;
  }
  await setDoc(ref, categoryWritePayload({
    id: UNCATEGORIZED_ID,
    name: t('recordUnknownCategory'),
    iconName: 'help_outline',
    colorInt: argb(0xff8e8e96),
    transactionType: 'expense',
    sortOrder: 999,
  }, now()));
}

/**
 * Firestore equality is type-sensitive. Older Android builds stored categoryId as a
 * number; UUID migration stores strings. Match both so delete/dedupe never miss
 * legacy rows (Android AppRepository.expenseDocsForCategory parity).
 */
async function expenseDocsForCategory(
  userId: string,
  categoryId: string,
  fromServer = true,
): Promise<QueryDocumentSnapshot[]> {
  const read = fromServer ? getDocsFromServer : getDocs;
  const byString = await read(query(expCol(userId), where('categoryId', '==', categoryId)));
  const asNumber = Number(categoryId);
  const byNumber =
    Number.isFinite(asNumber) && String(asNumber) === categoryId
      ? await read(query(expCol(userId), where('categoryId', '==', asNumber)))
      : null;
  const seen = new Set<string>();
  const out: QueryDocumentSnapshot[] = [];
  for (const d of [...byString.docs, ...(byNumber?.docs ?? [])]) {
    if (seen.has(d.id)) continue;
    seen.add(d.id);
    out.push(d);
  }
  return out;
}

/** Firestore caps a batch at 500 writes; leave headroom like the original callers did. */
const REASSIGN_CHUNK_SIZE = 450;

/**
 * Point a set of expenses at `targetCategoryId`, chunked, tolerating documents the
 * rules refuse. Returns how many could not be reassigned.
 *
 * Two failure modes this exists to survive, both found by the emulator tests:
 *
 *  - deleteCategory committed every linked expense in a single batch with no
 *    chunking at all, so deleting a category with 501+ transactions blew the
 *    500-write cap and failed outright.
 *  - A batch commits all or nothing. One legacy row carrying a field that
 *    validExpense's allowlist no longer permits therefore took its entire chunk
 *    down with it — measured: three healthy orphans, one bad one, zero repaired.
 *    Worse, sweepOrphanedExpenses only records the sweep on success, so such an
 *    account re-read its whole expenses collection on every cold start forever,
 *    which is precisely what the marker was introduced to stop.
 *
 * The batch stays the fast path. When one is rejected its chunk is retried a
 * document at a time so healthy rows still land, and the unfixable ones are
 * counted rather than thrown: a row the rules will never accept must not keep
 * blocking the ones they will.
 */
async function reassignExpenses(
  userId: string,
  docs: QueryDocumentSnapshot[],
  targetCategoryId: string,
): Promise<number> {
  if (docs.length === 0) return 0;
  const writeFence = expenseWriteFence(expenseRecoveryGeneration(await readExpenseRestore(userId)));
  const patch = { categoryId: targetCategoryId, idempotencyKey: deleteField(), writeFence };
  let unfixable = 0;
  for (let i = 0; i < docs.length; i += REASSIGN_CHUNK_SIZE) {
    const chunk = docs.slice(i, i + REASSIGN_CHUNK_SIZE);
    const batch = writeBatch(fs()!);
    chunk.forEach((d) => batch.update(d.ref, patch));
    try {
      await batch.commit();
    } catch (error) {
      // A rules-rejected legacy row poisons an otherwise healthy atomic batch. Retry
      // only that known permanent failure one document at a time. Network, auth, quota,
      // and unknown failures remain fatal so category deletion cannot strand references.
      if (!isPermissionDenied(error)) throw error;
      for (const item of chunk) {
        try {
          await updateDoc(item.ref, patch);
        } catch (itemError) {
          if (!isPermissionDenied(itemError)) throw itemError;
          unfixable += 1;
        }
      }
    }
  }
  return unfixable;
}

/** Resume Android-originated category type migrations on either client. */
async function resumeCategoryTypeMigrations(userId: string): Promise<void> {
  const categories = await getDocsFromServer(catCol(userId));
  let firstError: unknown = null;
  for (const category of categories.docs) {
    const data = category.data();
    const target = data.pendingTransactionType;
    if (data.migrationState !== 'migrating' ||
        !['expense', 'income', 'transfer'].includes(target) ||
        target === data.transactionType) {
      continue;
    }
    try {
      const linked = await expenseDocsForCategory(userId, category.id, true);
      const patch = {
        categoryId: category.id, transactionType: target, idempotencyKey: deleteField(),
        writeFence: expenseWriteFence(expenseRecoveryGeneration(await readExpenseRestore(userId))),
      };
      let unfixable = 0;
      for (let i = 0; i < linked.length; i += REASSIGN_CHUNK_SIZE) {
        const chunk = linked.slice(i, i + REASSIGN_CHUNK_SIZE);
        const batch = writeBatch(fs()!);
        // Coerce categoryId to canonical string id so legacy numeric-categoryId rows
        // satisfy validExpense() (AUS-A11) instead of wedging the migration forever.
        chunk.forEach(expense => batch.update(expense.ref, patch));
        try {
          await batch.commit();
        } catch (error) {
          if (!isPermissionDenied(error)) throw error;
          for (const expense of chunk) {
            try {
              await updateDoc(expense.ref, patch);
            } catch (itemError) {
              if (!isPermissionDenied(itemError)) throw itemError;
              unfixable += 1;
            }
          }
        }
      }
      if (unfixable > 0) {
        throw new Error(`CATEGORY_TYPE_MIGRATION_BLOCKED:${category.id}:${unfixable}`);
      }
      // Authoritative server re-verification (AUS-A05): confirm no remaining linked row
      // still holds the old transactionType before publishing the migrated category type.
      const remaining = await expenseDocsForCategory(userId, category.id, true);
      const stillOldType = remaining.filter((d) => d.data().transactionType !== target);
      if (stillOldType.length > 0) {
        throw new Error(`CATEGORY_TYPE_MIGRATION_INCOMPLETE:${category.id}:${stillOldType.length}`);
      }
      await runTransaction(fs()!, async (transaction) => {
        const latest = (await transaction.get(category.ref)).data();
        if (!latest) throw new Error(`CATEGORY_NOT_FOUND:${category.id}`);
        if (latest.migrationState === 'migrating' &&
            latest.pendingTransactionType === target &&
            latest.transactionType === data.transactionType) {
          if (target !== 'expense') transaction.delete(doc(fs()!, 'users', userId, CATEGORY_BUDGETS_COLLECTION, category.id));
          transaction.update(category.ref, {
            transactionType: target,
            migrationState: deleteField(),
            pendingTransactionType: deleteField(),
            updatedAt: now(),
          });
        } else if (latest.migrationState === 'migrating' || latest.transactionType !== target) {
          throw new Error(`CATEGORY_TYPE_MIGRATION_CONFLICT:${category.id}`);
        }
      });
    } catch (error) {
      // Do not let one blocked category starve healthy migrating categories behind it.
      if (!firstError) firstError = error;
    }
  }
  if (firstError) throw firstError;
}

function isPermissionDenied(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && 'code' in error
    && error.code === 'permission-denied';
}

function isOfflineOrNetworkError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const anyErr = error as Record<string, unknown>;
  const code = String(anyErr.code ?? '');
  const msg = String(anyErr.message ?? '').toLowerCase();
  return (
    code === 'unavailable' ||
    (code === 'failed-precondition' && msg.includes('offline')) ||
    msg.includes('client is offline') ||
    msg.includes('network') ||
    msg.includes('backend is unavailable') ||
    isKnownOffline()
  );
}

/** The browser reports no network at all, so server round trips can be skipped. */
function isKnownOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

async function readExpenseRestore(uid: string): Promise<DocumentData | undefined> {
  if (!fs()) return undefined;
  const ref = metaDoc(uid, RESTORE_OPERATION_DOC);
  try {
    return (await (isKnownOffline() ? getDocFromCache(ref) : getDoc(ref))).data();
  } catch {
    // A missing offline cache entry is provisional. Rules check the generation on replay.
    return undefined;
  }
}

function isActiveExpenseRestore(operation: DocumentData | undefined): boolean {
  if (!operation || operation.phase === 'COMPLETED' || operation.phase === 'ROLLED_BACK') return false;
  if (operation.snapshotMeta || operation.captureCheckpoint) return true;
  if (!['PREPARING', 'SNAPSHOT_READY', 'APPLYING', 'VERIFYING', 'ROLLING_BACK'].includes(operation.phase)) return false;
  const expiresAt = operation.progress?.leaseExpiresAt;
  return !(typeof expiresAt === 'number' && expiresAt > 0 && expiresAt < Date.now());
}

/**
 * How long Save waits for the server to acknowledge a write before reporting it as
 * queued on this device instead. Online acknowledgements normally arrive well inside it.
 */
const QUEUED_WRITE_GRACE_MS = 4_000;

/**
 * Wait for `ack` (the server's acknowledgement of a write to `path`), but only up to `graceMs`.
 *
 * The SDK applies a write to the local cache as soon as it is issued and resolves its
 * promise only when the server confirms it, so with no connection the promise never
 * settles. Past the grace period the write is handed to the queued-writes tracker (which
 * reports a late rejection and guards the tab against closing) and this returns, so
 * callers stop waiting on a server that is not there. A rejection inside the grace period
 * still throws, keeping online errors such as permission-denied visible to the caller.
 */
async function settleOrQueue(path: string, ack: Promise<void>, graceMs = isKnownOffline() ? 0 : QUEUED_WRITE_GRACE_MS): Promise<'synced' | 'queued'> {
  const owner = uid();
  trackInFlightWrite(ack, path);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const queued = new Promise<'queued'>((resolve) => {
    timer = setTimeout(() => resolve('queued'), graceMs);
  });
  try {
    const outcome = await Promise.race([ack.then(() => 'synced' as const), queued]);
    if (outcome === 'queued' && owner === uid()) trackQueuedWrite(ack);
    return outcome;
  } finally {
    clearTimeout(timer);
  }
}

/** The fields of a row to show again should its change be refused; an old row may lack some. */
function submissionContent(row: DocumentData): SubmissionContent {
  return {
    amount: Number(row.amount) || 0,
    dateMillis: Number(row.dateMillis) || 0,
    categoryId: String(row.categoryId ?? ''),
    note: String(row.note ?? ''),
    transactionType: row.transactionType === 'income' ? 'income' : 'expense',
  };
}

/** Lets the caller of an edit or deletion keep it until the server has answered. */
export interface ExpenseChangeTracker {
  /** Runs before the write; not called when there is nothing to write. */
  begin: (uid: string, change: ExpenseChange, content: SubmissionContent) => Promise<void>;
  /** The write returned before the server's answer, which `ack` will carry. */
  queued: (ack: Promise<void>) => void;
}

async function deleteCategoryInto(userId: string, id: string, targetId?: string, keepBudget = false): Promise<void> {
  const source = catDoc(userId, id);
  const sourceData = (await getDocFromServer(source)).data();
  if ((sourceData?.recurringTemplateCount ?? 0) > 0) throw new Error('CATEGORY_HAS_RECURRING');
  const storedAt = typeof sourceData?.updatedAt === 'number' ? sourceData.updatedAt : 0;
  const barrierTs = Math.max(now(), storedAt);
  await setDoc(source, { deletionState: 'deleting', updatedAt: barrierTs }, { merge: true });
  try {
    let linked = await expenseDocsForCategory(userId, id);
    if (!targetId) {
      if (linked.some(row => row.data().deleted !== true)) throw new CategoryInUseError();
    } else {
      if (linked.length > 0) {
        if (targetId === UNCATEGORIZED_ID) await ensureUncategorizedCategory(userId);
        await reassignExpenses(userId, linked, targetId);
      }
      linked = await expenseDocsForCategory(userId, id);
      if (linked.length > 0) throw new CategoryInUseError();
    }
    const budgetRef = (categoryId: string) => doc(fs()!, 'users', userId, CATEGORY_BUDGETS_COLLECTION, categoryId);
    if (targetId && keepBudget) {
      await runTransaction(fs()!, async (transaction) => {
        const budget = (await transaction.get(budgetRef(id))).data();
        const kept = await transaction.get(budgetRef(targetId));
        if (budget && !kept.exists()) transaction.set(budgetRef(targetId), { ...budget, updatedAt: now() });
        transaction.delete(budgetRef(id));
        transaction.delete(source);
      });
    } else {
      const finalBatch = writeBatch(fs()!);
      finalBatch.delete(budgetRef(id));
      finalBatch.delete(source);
      await finalBatch.commit();
    }
  } catch (error) {
    // Recovery is identity-safe: only this source document is reopened. If the cleanup
    // itself cannot reach Firestore, the next delete resumes from `deleting`.
    try {
      await updateDoc(source, { deletionState: deleteField(), updatedAt: Math.max(now(), barrierTs) });
    } catch {
      // Preserve the original failure. A stranded barrier is resumable by retrying delete.
    }
    throw error;
  }
}

/** Prefer lowest sortOrder, then id (Android CategoryDedupe parity). */
export function pickDedupeMaster(group: Category[]): Category {
  if (group.length === 0) throw new Error('dedupe group must not be empty');
  return [...group].sort((a, b) => {
    if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
    return a.id.localeCompare(b.id);
  })[0]!;
}

export type ExpenseServerState = 'stored' | 'absent' | 'pending';

export const expenseRepository = {

  /** Soft-capped one-shot expense fetch for export. All Time views subscribe instead. */
  async getAllExpensesCapped(max = 5_000): Promise<{ items: Expense[]; truncated: boolean }> {
    const u = uid();
    if (!u) return { items: [], truncated: false };

    // Share one network round-trip between concurrent callers rather than
    // letting each mounted view start its own.
    if (allExpensesInFlight && allExpensesInFlight.uid === u && allExpensesInFlight.max === max) {
      return allExpensesInFlight.promise;
    }

    const promise = (async () => {
      const snap = await getDocsFromServer(query(expCol(u), orderBy('dateMillis', 'desc'), limit(max + 1)));
      if (uid() !== u) throw new Error('AUTH_ACCOUNT_CHANGED');
      if (snap.metadata.hasPendingWrites) throw new Error('EXPENSE_EXPORT_PENDING_WRITES');
      const truncated = snap.docs.length > max;
      const docs = truncated ? snap.docs.slice(0, max) : snap.docs;
      if (truncated) {
        console.warn(`[expenseRepository] getAllExpenses capped at ${max} rows`);
      }
      const result = {
        items: docs
          .map((d) => ({ ...d.data(), id: d.id } as Expense))
          .filter((e) => e.deleted !== true)
          .sort((a, b) => b.dateMillis - a.dateMillis || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)),
        truncated,
      };
      return result;
    })();

    allExpensesInFlight = { uid: u, max, promise };
    try {
      return await promise;
    } finally {
      if (allExpensesInFlight?.promise === promise) allExpensesInFlight = null;
    }
  },

  /** All Time uses the shared history store. Scoped Record can show a recent slice while
   * the complete period loads. Insights subscribes directly to the complete period. */
  onRecordExpenses(start: number | null, end: number | null,
    cb: (items: Expense[], error: boolean, incomplete: boolean, history?: HistoryStatus) => void,
    progressive = false): Unsubscribe & { setForeground?: (foreground: boolean) => void } {
    const userId = uid();
    if (!userId) { cb([], false, false); return () => {}; }
    if (start == null || end == null) {
      return allTimeHistoryStore.subscribe(userId, cb);
    }
    const source = query(expCol(userId), where('dateMillis', '>=', start),
      where('dateMillis', '<', end), orderBy('dateMillis', 'desc'));
    const decode = (docs: QueryDocumentSnapshot<DocumentData>[]) => docs
      .map(d => ({
        ...d.data(),
        id: d.id,
        ...(d.metadata.hasPendingWrites ? { hasPendingWrites: true } : {}),
      } as Expense))
      .filter(e => e.deleted !== true);

    if (!progressive) {
      return onSnapshot(source, { includeMetadataChanges: true },
        snap => cb(decode(snap.docs), false, snap.metadata.fromCache),
        () => cb([], true, true));
    }

    // One sentinel beyond the first two rendered batches. A smaller server result
    // covers the period with this single target. The large fallback uses the original
    // listener so changes, removals and every filter work across the full date range.
    const previewLimit = 121;
    let active = true;
    let foreground = true;
    let overflow = false;
    let full: Unsubscribe | undefined;
    let fullEpoch = 0;
    let expandTimer: ReturnType<typeof setTimeout> | undefined;
    let latest: Expense[] = [];
    let complete = false;
    const valid = () => active && uid() === userId;

    const expand = () => {
      if (!foreground || !overflow || full || expandTimer) return;
      // Give the preview a chance to paint and avoid repeatedly starting a full
      // target during rapid tab switches. Only an unconfirmed target is interrupted.
      expandTimer = setTimeout(() => {
        expandTimer = undefined;
        if (!valid() || !foreground || !overflow) return;
        const epoch = ++fullEpoch;
        full = onSnapshot(source, { includeMetadataChanges: true }, result => {
          if (!valid() || epoch !== fullEpoch) return;
          const rows = decode(result.docs);
          if (!complete && !result.metadata.fromCache && !result.metadata.hasPendingWrites) {
            complete = true;
            stopPreview();
          } else if (!complete && latest.length > rows.length) {
            return;
          }
          latest = rows;
          cb(latest, false, result.metadata.fromCache || result.metadata.hasPendingWrites);
        }, () => { if (valid() && epoch === fullEpoch) cb(latest, true, true); });
      }, 200);
    };

    const stopPreview = onSnapshot(query(source, limit(previewLimit)), { includeMetadataChanges: true }, snap => {
      if (!valid() || complete) return;
      overflow = snap.size === previewLimit;
      const rows = decode(snap.docs);
      if (!full || rows.length >= latest.length) {
        latest = rows;
        cb(latest, false, overflow || snap.metadata.fromCache || snap.metadata.hasPendingWrites);
      }
      expand();
    }, () => { if (valid()) cb(latest, true, true); });

    const stopExpansion = () => {
      clearTimeout(expandTimer);
      expandTimer = undefined;
      fullEpoch++;
      full?.();
      full = undefined;
    };
    return Object.assign(() => {
      active = false;
      stopPreview();
      stopExpansion();
    }, {
      setForeground(next: boolean) {
        foreground = next;
        if (next) expand();
        else if (!complete) stopExpansion();
      },
    });
  },

  async getAllCategories(): Promise<Category[]> {
    const userId = uid(); if (!userId) return [];
    const snap = await getDocs(query(catCol(userId), orderBy('sortOrder')));
    return snap.docs.map(d => ({ ...d.data(), id: d.id } as Category));
  },

  async getAllCategoriesFromServer(): Promise<Category[]> {
    const userId = uid(); if (!userId) return [];
    const snap = await getDocsFromServer(catCol(userId));
    if (uid() !== userId) throw new Error('AUTH_ACCOUNT_CHANGED');
    if (snap.metadata.hasPendingWrites) throw new Error('CATEGORY_EXPORT_PENDING_WRITES');
    return snap.docs.map(d => ({ ...d.data(), id: d.id } as Category));
  },

  /**
   * Seed default categories when the user's collection is empty (mirrors Android).
   * If categories already exist, runs dedupe only — never re-seeds.
   */
  async ensureSeeded(): Promise<void> {
    const userId = uid();
    if (!userId || !fs()) return;
    try {
      requireVerifiedEmail();
    } catch {
      return;
    }
    await ensureSeededFlights.run(userId, async () => {
      try {
        // Never re-seed while deletion is pending. Retrying deletion is the
        // only safe exit from a potentially partial destructive operation.
        // Cache the recovery generation before users start editing the ledger offline.
        const [deletionPending] = await Promise.all([
          expenseRepository.isAccountDeletionPending(userId),
          readExpenseRestore(userId),
        ]);
        if (deletionPending) {
          console.warn('[ensureSeeded] skipped: account deletion incomplete');
          return;
        }
        // A process/tab may have died between a submission's Firestore write landing
        // and its journal entry being cleared. Reconcile rather than resubmit: this
        // never attempts a write, so it can only ever forget bookkeeping for an
        // operation that already succeeded, never collide with a later, unrelated
        // submission. See DATA-1.
        try {
          await reconcilePendingExpenseSubmissions(userId, async (operationId) => {
            return (await expenseRepository.expenseExistsForOperation(userId, operationId)) !== null;
          });
        } catch (err) {
          console.warn('[ensureSeeded] pending submission reconciliation failed', err);
        }
        const markerRef = metaDoc(userId, DEDUPE_DOC);
        const marker = (await getDoc(markerRef)).data();
        // Android is the only UI that starts category type changes, but either client
        // must be able to finish one after the initiating process dies.
        await resumeCategoryTypeMigrations(userId);
        const snap = await getDocs(catCol(userId));
        // Dedupe and the orphan sweep are both full-collection reads — by far the most
        // expensive thing this app does. Each runs at most once per account rather than
        // on every cold start / sign-in, and the sweep is skipped when dedupe just ran it.
        // Manual calls to deduplicateCategories() (e.g. CategoriesView's "Deduplicate"
        // button) bypass these markers entirely since they call the function directly.
        let sweptNow = false;
        if (snap.empty) {
          const ts = now();
          await Promise.all(
            DEFAULT_CATEGORIES(t).map(async (cat) => {
              const id = crypto.randomUUID();
              await setDoc(catDoc(userId, id), categoryWritePayload({ ...cat, id }, ts));
            }),
          );
        } else if (marker?.categoriesDeduped !== true) {
          await expenseRepository.deduplicateCategories();
          sweptNow = true;
          await setDoc(markerRef, { categoriesDeduped: true, ranAt: now() }, { merge: true });
        }
        if (!sweptNow && needsOrphanScan(marker)) {
          try {
            await sweepOrphanedExpenses(userId);
          } catch {
            // best-effort
          }
        }
        try {
          await clearDeletedExpenses(userId);
        } catch {
          // best-effort: the marked rows are found again on the next start
        }
        // Remove the legacy Uncategorized sentinel (id "0") so it stays gone — but only
        // once nothing points at it. deleteCategory reassigns linked transactions to this
        // sink, and firestore.rules requires the target category to exist on every expense
        // update, so clearing it while still referenced orphaned those rows. On web the
        // edit form then silently re-pointed them at whatever category happened to be
        // first, quietly changing the user's categorisation.
        try {
          const sentinel = await getDoc(catDoc(userId, UNCATEGORIZED_ID));
          if (sentinel.exists() && (await expenseDocsForCategory(userId, UNCATEGORIZED_ID)).length === 0) {
            await deleteCategoryInto(userId, UNCATEGORIZED_ID);
          }
        } catch {
          // ignore — doc may already be absent
        }
      } catch (err) {
        console.warn('[ensureSeeded]', err);
      }
    });
  },

  async isAccountDeletionPending(targetUid?: string): Promise<boolean> {
    const userId = targetUid ?? uid();
    if (!userId || !fs()) return false;
    const snap = await getDoc(metaDoc(userId, ACCOUNT_DELETION_DOC));
    return snap.data()?.pendingDeletion === true;
  },

  async isRestoreOperationActive(): Promise<boolean> {
    const userId = uid();
    return !!userId && isActiveExpenseRestore(await readExpenseRestore(userId));
  },

  async markAccountDeletionPending(): Promise<void> {
    const userId = uid();
    if (!userId) throw new Error('Not signed in');
    await setDoc(metaDoc(userId, ACCOUNT_DELETION_DOC), {
      pendingDeletion: true,
      state: 'deleting',
      startedAt: now(),
    });
  },

  /**
   * `cb`'s second argument is `true` when the listener failed. Callers must not
   * treat `[]` + error as “user has no categories” (that would relabel every
   * expense as unknown). Prefer keeping the last good list on error.
   */
  onCategoriesChanged(cb: (cats: Category[], error?: boolean) => void): Unsubscribe {
    const userId = uid();
    if (!userId) {
      cb([]);
      return () => {};
    }
    return onSnapshot(
      query(catCol(userId), orderBy('sortOrder')),
      (snap) => {
        cb(snap.docs.map(d => ({ ...d.data(), id: d.id } as Category)));
      },
      (err) => {
        console.error('[onCategoriesChanged]', err);
        cb([], true);
      },
    );
  },

  // SECURE: client UUID so creates are idempotent under retries
  async insertCategory(cat: Omit<Category, 'id'>): Promise<string> {
    requireVerifiedEmail();
    const userId = uid(); if (!userId) throw new Error('Not signed in');
    const sanitizedName = CategoryValidator.sanitize(cat.name);
    if (!CategoryValidator.isValid(sanitizedName)) {
      throw new Error('INVALID_CATEGORY_NAME');
    }
    const id = crypto.randomUUID();
    await setDoc(
      catDoc(userId, id),
      categoryWritePayload({ ...cat, id, name: sanitizedName }, now()),
    );
    return id;
  },

  async updateCategory(cat: Category): Promise<void> {
    requireVerifiedEmail();
    const userId = uid(); if (!userId || !cat.id) return;
    const sanitizedName = CategoryValidator.sanitize(cat.name);
    if (!CategoryValidator.isValid(sanitizedName)) {
      throw new Error('INVALID_CATEGORY_NAME');
    }
    const snap = await getDoc(catDoc(userId, cat.id));
    if (!snap.exists() || (snap.data() as any)?.deleted === true) {
      throw new Error('CATEGORY_NOT_FOUND');
    }
    const current = snap.data();
    if (current && current.transactionType !== cat.transactionType && (current.recurringTemplateCount ?? 0) > 0) {
      throw new Error('CATEGORY_HAS_RECURRING');
    }
    const storedAt = typeof current?.updatedAt === 'number' ? current.updatedAt : 0;
    await updateDoc(
      catDoc(userId, cat.id),
      categoryWritePayload({ ...cat, name: sanitizedName }, Math.max(now(), storedAt)) as Record<string, any>,
    );
  },

  /**
   * Renumber a set of categories in one atomic batch.
   *
   * The batch is deliberate: a reorder touches every category in a type, and a
   * per-document fallback like reassignExpenses' would leave the type half-renumbered —
   * worse than either the old or the new order. The price is that one row the rules
   * refuse takes the whole batch down, which used to surface as a generic "update failed"
   * that repeated forever with no way to tell which category was at fault. Screen for
   * that up front and name the row instead.
   */
  async updateCategoriesBatch(categories: Category[]): Promise<void> {
    requireVerifiedEmail();
    const userId = uid(); if (!userId) return;
    const firestore = fs(); if (!firestore) return;
    const ts = now();
    const payloads = categories
      .filter((cat) => cat.id)
      .map((cat) => {
        const name = CategoryValidator.sanitize(cat.name);
        const storedAt = typeof cat.updatedAt === 'number' ? cat.updatedAt : 0;
        return categoryWritePayload({ ...cat, name: name || cat.name }, Math.max(ts, storedAt));
      });

    const rejected = payloads.filter((p) => !isRulesWritableCategory(p as WritableCategoryShape));
    if (rejected.length > 0) {
      const names = rejected.map((c) => String(c.name ?? c.id ?? '')).join(', ');
      throw new UnwritableCategoryError(names);
    }

    const batch = writeBatch(firestore);
    for (const payload of payloads) {
      batch.update(catDoc(userId, String(payload.id)), payload as Record<string, any>);
    }
    await batch.commit();
  },

  // Raise a Firestore-visible barrier before reading references. Rules reject new
  // expense references until reassignment and deletion finish.
  async deleteCategory(id: string): Promise<void> {
    requireVerifiedEmail();
    const userId = uid(); if (!userId) return;
    await deleteCategoryInto(
      userId,
      id,
      id === UNCATEGORIZED_ID ? undefined : UNCATEGORIZED_ID,
    );
  },

  /**
   * Whether this exact operation's expense document already exists server-side, and
   * its id if so. Always a server-only read (`getDocFromServer`, never `getDoc`): an
   * offline/incomplete cache must never be mistaken for "confirmed absent" and
   * green-light an unsafe retry — a false negative here could create a real
   * duplicate. This is the one existence check both cold-start reconciliation
   * (ensureSeeded, below) and immediate post-write reconciliation
   * (useAddTransactionViewModel's insertExpenseReconciled) share, rather than two
   * competing implementations of the same lookup — see DATA-1 and the
   * server-success/client-timeout fix.
   */
  /**
   * What the *server* holds for this operation. The SDK lays this device's unsent writes
   * over a server read, so a row that is only queued here also "exists". That is no answer
   * yet: the server may still accept or refuse it.
   */
  async expenseServerState(userId: string, operationId: string): Promise<ExpenseServerState> {
    const snap = await getDocFromServer(expDoc(userId, await expenseDocumentId(operationId)));
    if (snap.metadata.hasPendingWrites) return 'pending';
    return snap.exists() ? 'stored' : 'absent';
  },
  /**
   * Whether an edit or deletion is in effect on the server. Compares the values, not the
   * revision: a later change to other fields must not make a saved edit look refused. A later
   * change to the same field does, and is then reported as refused or replaced.
   */
  async expenseChangeServerState(
    userId: string, change: ExpenseChange & { content: SubmissionContent },
  ): Promise<ExpenseServerState> {
    const snap = await getDocFromServer(expDoc(userId, change.expenseId));
    if (snap.metadata.hasPendingWrites) return 'pending';
    const row = snap.data();
    const live = row !== undefined && row.deleted !== true;
    if (change.deleted) return live ? 'absent' : 'stored';
    return live && change.fields.every((field) => row[field] === change.content[field]) ? 'stored' : 'absent';
  },
  /** The operation's document id if the server is known to hold it. */
  async expenseExistsForOperation(userId: string, operationId: string): Promise<string | null> {
    const state = await expenseRepository.expenseServerState(userId, operationId);
    return state === 'stored' ? expenseDocumentId(operationId) : null;
  },

  async getExpenseById(id: string): Promise<Expense | undefined> {
    const userId = uid(); if (!userId) return undefined;
    try {
      const snap = await getDocFromCache(expDoc(userId, id));
      if (snap.exists()) return snap.data().deleted === true ? undefined : { ...snap.data(), id: snap.id } as Expense;
    } catch {
      // Not in cache, try default / server getDoc
    }
    try {
      const snap = await getDoc(expDoc(userId, id));
      if (snap.exists() && snap.data().deleted !== true) return { ...snap.data(), id: snap.id } as Expense;
    } catch {
      // Offline or network error
    }
    return undefined;
  },

  async getAllExpensesForBackup(pageSize = 1_000): Promise<Expense[]> {
    const u = uid();
    if (!u) return [];
    const all: Expense[] = [];
    let lastDoc: QueryDocumentSnapshot | null = null;
    while (true) {
      const q: Query<DocumentData> = lastDoc
        ? query(expCol(u), orderBy(documentId()), startAfter(lastDoc), limit(pageSize))
        : query(expCol(u), orderBy(documentId()), limit(pageSize));
      const snap = await getDocsFromServer(q);
      if (uid() !== u) throw new Error('AUTH_ACCOUNT_CHANGED');
      if (snap.metadata.hasPendingWrites) throw new Error('EXPENSE_EXPORT_PENDING_WRITES');
      if (snap.empty) break;
      for (const d of snap.docs) {
        const data = d.data();
        if (data.deleted !== true) {
          all.push({ ...data, id: d.id } as Expense);
        }
      }
      if (snap.docs.length < pageSize) break;
      lastDoc = snap.docs[snap.docs.length - 1];
    }
    return all;
  },

  async getExpensesInRange(start: number, end: number): Promise<Expense[]> {
    const userId = uid(); if (!userId) return [];
    const q = query(expCol(userId), where('dateMillis', '>=', start), where('dateMillis', '<', end), orderBy('dateMillis', 'desc'));
    const snap = await getDocs(q);
    return snap.docs
      .map(d => ({ ...d.data(), id: d.id } as Expense))
      .filter(e => e.deleted !== true);
  },

  /** Report failure and cache coverage separately so an empty result can be qualified. */
  onExpensesInRange(start: number, end: number, cb: (exps: Expense[], error: boolean, incomplete: boolean) => void): Unsubscribe {
    const userId = uid();
    if (!userId) {
      cb([], false, true);
      return () => {};
    }
    const q = query(
      expCol(userId),
      where('dateMillis', '>=', start),
      where('dateMillis', '<', end),
      orderBy('dateMillis', 'desc'),
    );
    return onSnapshot(
      q,
      { includeMetadataChanges: true },
      (snap) => {
        cb(
          snap.docs
            .map(d => ({ ...d.data(), id: d.id } as Expense))
            .filter(e => e.deleted !== true),
          false,
          snap.metadata.fromCache,
        );
      },
      (err) => {
        console.error('[onExpensesInRange]', err);
        cb([], true, true);
      },
    );
  },

  async countExpensesForCategory(id: string): Promise<number> {
    const u = uid(); if (!u) return 0;
    // Live rows only, mirroring Android: soft-deleted rows are invisible
    // everywhere else, so the delete warning must not count them.
    return (await expenseDocsForCategory(u, id))
      .filter((d) => d.data().deleted !== true).length;
  },

  // A keyed create derives remote identity from the key. The check-and-set on the
  // deterministic id allows offline queuing while ensuring retries or duplicate
  // submissions never overwrite a later edit of the row.
  //
  // `onQueued` receives the server's pending answer when this returns before it: the
  // transaction is then on this device only, and may still be refused.
  async insertExpense(
    expense: Omit<Expense, 'id'>,
    idempotencyKey?: string,
    expectedUid?: string,
    onQueued?: (ack: Promise<void>) => void,
  ): Promise<string> {
    const userId = uid(); if (!userId) throw new Error('Not signed in');
    if (expectedUid != null && userId !== expectedUid) throw new Error('AUTH_ACCOUNT_CHANGED');
    requireVerifiedEmail();
    const operation = await readExpenseRestore(userId);
    if (isActiveExpenseRestore(operation)) {
      throw new Error('ACCOUNT_RESTORE_IN_PROGRESS');
    }
    const writeFence = expenseWriteFence(expenseRecoveryGeneration(operation));
    if (idempotencyKey) {
      // Historical releases used random document ids. Find those first so upgrading a
      // user cannot create a deterministic second copy of an already-recorded expense.
      try {
        const dupQuery = query(expCol(userId), where('idempotencyKey', '==', idempotencyKey), limit(1));
        const dupSnap = isKnownOffline() ? await getDocsFromCache(dupQuery) : await getDocs(dupQuery);
        if (!dupSnap.empty) return dupSnap.docs[0].id;
      } catch {
        // Query may fail offline if not indexed/cached; proceed with deterministic id.
      }

      const id = await expenseDocumentId(idempotencyKey);
      const ref = expDoc(userId, id);
      const payload = { ...expenseWritePayload(
        { ...expense, id },
        // Historical rules bound the raw compatibility field. Identity itself has no
        // such limit because only the fixed-size hash is used as the document path.
        { updatedAt: now(), idempotencyKey: idempotencyKey.length < 128 ? idempotencyKey : undefined },
      ), writeFence };

      // Check if document already exists in local cache before attempting transaction/network
      try {
        const cached = await getDocFromCache(ref);
        if (cached.exists()) return id;
      } catch {
        // Not in local cache
      }

      // Primary online path: atomic transaction guarantees create-if-absent across concurrent devices/tabs.
      // A transaction needs the server, so with no network go straight to the queued write.
      try {
        if (isKnownOffline()) throw new Error('client is offline');
        if (uid() !== userId) throw new Error('AUTH_ACCOUNT_CHANGED');
        const created = await runTransaction(fs()!, async (transaction) => {
          const existing = await transaction.get(ref);
          if (existing.exists()) return false;
          if (uid() !== userId) throw new Error('AUTH_ACCOUNT_CHANGED');
          transaction.set(ref, payload);
          return true;
        });
        if (created) emitDataChanged();
        return id;
      } catch (txError: unknown) {
        if (isOfflineOrNetworkError(txError)) {
          // Offline fallback: check local/server document if available, then setDoc
          try {
            const existing = await getDoc(ref);
            if (existing.exists()) return id;
          } catch {
            // Document unavailable while offline
          }
          // Known offline: the server acknowledgement cannot arrive, so report the
          // entry as queued at once rather than after the grace period.
          if (uid() !== userId) throw new Error('AUTH_ACCOUNT_CHANGED');
          const ack = setDoc(ref, payload);
          if (await settleOrQueue(ref.path, ack, 0) === 'queued') onQueued?.(ack);
          emitDataChanged();
          return id;
        }
        throw txError;
      }
    }
    const id = crypto.randomUUID();
    if (uid() !== userId) throw new Error('AUTH_ACCOUNT_CHANGED');
    const ref = expDoc(userId, id);
    await settleOrQueue(ref.path, setDoc(
      ref,
      { ...expenseWritePayload(
        { ...expense, id },
        { updatedAt: now(), idempotencyKey },
      ), writeFence },
    ));
    emitDataChanged();
    return id;
  },

  /**
   * [original] is the transaction as the editor loaded it. With it, only the fields the
   * user changed are written (AUS-104, see expenseUpdatePatch); without it, the whole row.
   */
  async updateExpense(expense: Expense, original?: Expense, tracker?: ExpenseChangeTracker): Promise<void> {
    const userId = uid();
    if (!userId) throw new Error('Not signed in');
    if (!expense.id) throw new Error('EXPENSE_NOT_FOUND');
    requireVerifiedEmail();
    const operation = await readExpenseRestore(userId);
    if (isActiveExpenseRestore(operation)) {
      throw new Error('ACCOUNT_RESTORE_IN_PROGRESS');
    }
    const existing = await getDoc(expDoc(userId, expense.id));
    if (!existing.exists() || (existing.data() as any)?.deleted === true) {
      throw new Error('EXPENSE_NOT_FOUND');
    }
    const existingData = existing.data() as Record<string, unknown>;
    const existingUpdatedAt = typeof existingData?.updatedAt === 'number' ? existingData.updatedAt : 0;
    const edited = expenseWritePayload(expense);
    const patch = expenseUpdatePatch(
      edited,
      original ? expenseWritePayload(original) : null,
      existingData,
    );
    // Nothing changed: no write, so no new revision and the row keeps its key.
    if (Object.keys(patch).length === 0) return;
    await tracker?.begin(
      userId,
      { expenseId: expense.id, deleted: false, fields: Object.keys(patch) as ExpenseChange['fields'] },
      submissionContent(edited),
    );
    if (uid() !== userId) throw new Error('AUTH_ACCOUNT_CHANGED');
    const ref = expDoc(userId, expense.id);
    try {
      const ack = updateDoc(
        ref,
        {
          ...patch,
          updatedAt: Math.max(now(), existingUpdatedAt),
          idempotencyKey: deleteField(),
          writeFence: expenseWriteFence(expenseRecoveryGeneration(operation)),
        } as Record<string, any>,
      );
      if (await settleOrQueue(ref.path, ack) === 'queued') tracker?.queued(ack);
    } catch (err: any) {
      if (err?.code === 'not-found' || err?.message?.includes('not-found') || err?.message?.includes('No document to update')) {
        throw new Error('EXPENSE_NOT_FOUND');
      }
      throw err;
    }
    emitDataChanged();
  },

  async deleteExpense(id: string, expectedUid?: string, tracker?: ExpenseChangeTracker): Promise<Expense | null> {
    const userId = uid(); if (!userId) return null;
    if (expectedUid != null && userId !== expectedUid) throw new Error('AUTH_ACCOUNT_CHANGED');
    requireVerifiedEmail();
    const operation = await readExpenseRestore(userId);
    if (isActiveExpenseRestore(operation)) throw new Error('ACCOUNT_RESTORE_IN_PROGRESS');
    const ref = expDoc(userId, id);
    const snapshot = await (isKnownOffline() ? getDocFromCache(ref) : getDoc(ref));
    const expense = snapshot.data();
    if (!expense || expense.deleted === true) return null;
    await tracker?.begin(userId, { expenseId: id, deleted: true, fields: [] }, submissionContent(expense));
    if (uid() !== userId) throw new Error('AUTH_ACCOUNT_CHANGED');
    const ack = updateDoc(ref, {
      deleted: true,
      deleteFence: {
        generation: expenseRecoveryGeneration(operation),
        revision: expense.updatedAt ?? null,
      },
    });
    if (await settleOrQueue(ref.path, ack) === 'queued') tracker?.queued(ack);
    emitDataChanged();
    return { ...expense, id } as Expense;
  },

  /**
   * Month-to-date spend for the budget warning.
   *
   * Runs on every save, and used to pull every expense document in the month to
   * add up one number — 200 transactions in a month meant 200 reads per save.
   * A server-side sum() is billed at one read per 1,000 documents matched, so
   * this is ~1 read regardless of history size.
   *
   * The excluded id (the row being edited, already counted by the server) costs
   * one extra direct read to subtract. Still two reads instead of N.
   */
  async sumMonthExpenses(start: number, end: number, excludeExpenseId?: string): Promise<number> {
    const userId = uid();
    if (!userId) return 0;
    const scoped = query(
      expCol(userId),
      where('transactionType', '==', 'expense'),
      where('dateMillis', '>=', start),
      where('dateMillis', '<', end),
    );
    // sum() has no way to skip the legacy soft-deleted rows in a single pass:
    // `deleted` is absent on every row written since, so no equality filter
    // matches both shapes, and an inequality would collide with the range on
    // dateMillis. Summing the deleted subset on its own and subtracting it is
    // one extra aggregate read (still ~1 per 1,000 documents) and — unlike
    // purging the rows — leaves the user's data untouched.
    // Both passes need `amount` in their composite index, because an aggregation
    // indexes the field it aggregates, not just the ones it filters on:
    // (transactionType, dateMillis, amount) and (transactionType, deleted,
    // dateMillis, amount). Getting this wrong fails with FAILED_PRECONDITION at
    // runtime and nowhere else — the emulator invents indexes on demand, and the
    // caller swallows the error, so only a real device with a budget set shows it.
    const [allAgg, deletedAgg] = await Promise.all([
      getAggregateFromServer(scoped, { total: sum('amount') }),
      getAggregateFromServer(query(scoped, where('deleted', '==', true)), { total: sum('amount') }),
    ]);
    let totalMinor = toMinorUnits(Number(allAgg.data().total ?? 0)) - toMinorUnits(Number(deletedAgg.data().total ?? 0));

    if (excludeExpenseId) {
      const excluded = await getDoc(expDoc(userId, excludeExpenseId));
      const data = excluded.data();
      // Only subtract when it actually falls inside the summed set. A
      // soft-deleted row never does — it came straight back out above.
      if (
        data &&
        data.transactionType === 'expense' &&
        data.deleted !== true &&
        typeof data.dateMillis === 'number' &&
        data.dateMillis >= start &&
        data.dateMillis < end
      ) {
        totalMinor -= toMinorUnits(Number(data.amount ?? 0));
      }
    }

    return fromMinorUnits(Math.max(0, totalMinor));
  },

  /**
   * Merges categories with the same name and type. A recurring item keeps its category, so
   * the one it uses survives. Returns the names of groups where that is not enough, because
   * recurring items use more than one of the duplicates; everything else is merged (DATA-001).
   */
  async deduplicateCategories(): Promise<string[]> {
    requireVerifiedEmail();
    const userId = uid(); if (!userId) return [];

    // SECURE: Raw fetch to catch documents missing 'sortOrder'
    const snap = await getDocs(catCol(userId));
    // Keep the Uncategorized sentinel out of dedupe groups (matches Android)
    const categories = snap.docs
      .map(d => ({ ...d.data(), id: d.id } as Category))
      .filter(c => c.id !== UNCATEGORIZED_ID);

    const usedByRecurring = new Set(snap.docs.filter(d => (d.data().recurringTemplateCount ?? 0) > 0).map(d => d.id));
    const blocked = new Set<string>();

    const groups: Record<string, Category[]> = {};
    categories.forEach(cat => {
      const tag = localeTag(getLocale());
      const key = `${cat.name.toLocaleLowerCase(tag).trim()}_${cat.transactionType}`;
      if (!groups[key]) groups[key] = [];
      groups[key].push(cat);
    });

    // Each duplicate group is independent of the others (disjoint category docs / expense
    // sets), so groups run concurrently. Within a group, ops stay sequential per duplicate:
    // the batch commit must wait on that duplicate's own getDocs read before it can fire.
    const resolveGroup = async (master: Category, duplicates: Category[]) => {
      for (const dup of duplicates) {
        try {
          await deleteCategoryInto(userId, dup.id, master.id, true);
        } catch (error) {
          if (!(error instanceof Error) || error.message !== 'CATEGORY_HAS_RECURRING') throw error;
          blocked.add(master.name);
        }
      }
    };

    await Promise.all(
      Object.values(groups)
        .filter(group => group.length > 1)
        .map(group => {
          const inUse = group.filter((c) => usedByRecurring.has(c.id));
          const master = pickDedupeMaster(inUse.length > 0 ? inUse : group);
          const duplicates = group.filter((c) => c.id !== master.id);
          return resolveGroup(master, duplicates);
        }),
    );

    // Repair missing sortOrder fields. Awaited with a per-write catch: these
    // used to be fire-and-forget, so a rejected write surfaced as an unhandled
    // rejection (a mystery crash report) while the orphan sweep below raced it.
    const finalSnap = await getDocs(catCol(userId));
    const repairs: Array<Promise<void>> = [];
    finalSnap.docs.forEach((d, i) => {
        if (d.data().sortOrder === undefined) {
            repairs.push(
                setDoc(d.ref, { sortOrder: i }, { merge: true })
                    .catch((err) => console.error('[expenseRepository] sortOrder repair failed', d.id, err)),
            );
        }
    });
    await Promise.all(repairs);

    // Dedupe's own TOCTOU window can orphan an expense, and this is the user's
    // "repair my categories" action — so sweep here rather than on every launch.
    await sweepOrphanedExpenses(userId);
    return [...blocked];
  },

  /**
   * Wipe every known account document while retaining meta/accountDeletion. All
   * emptiness checks are server-only: an offline/incomplete cache must never allow
   * the irreversible Firebase Auth deletion that follows.
   */
  // DEL-1: iterates the shared firestorePaths registry rather than an independent,
  // hand-maintained list — a new deletable collection/doc added there is picked up
  // here automatically, and firestorePaths.test.ts fails if a new path is ever added
  // to the registry without being classified as deletable or intentionally retained.
  async deleteAllUserData(): Promise<void> {
    const userId = uid();
    if (!userId) throw new Error('Not signed in');
    for (const name of DELETABLE_USER_COLLECTIONS) {
      await deleteCollectionBatched(collectionRef(userId, name));
    }
    const docRefs = DELETABLE_USER_DOCS.map((d) => doc(fs()!, 'users', userId, d.collection, d.id));
    for (const ref of docRefs) {
      await deleteDoc(ref);
    }

    for (const name of DELETABLE_USER_COLLECTIONS) {
      if (!(await getDocsFromServer(query(collectionRef(userId, name), limit(1)))).empty) {
        throw new Error(`${name}_deletion_verification_failed`);
      }
    }
    for (const d of DELETABLE_USER_DOCS) {
      const ref = doc(fs()!, 'users', userId, d.collection, d.id);
      if ((await getDocFromServer(ref)).exists()) {
        throw new Error(`${d.collection}/${d.id}_deletion_verification_failed`);
      }
    }
    emitDataChanged();
  },

};

async function deleteCollectionBatched(colRef: ReturnType<typeof collection>): Promise<void> {
  for (;;) {
    const snap = await getDocsFromServer(query(colRef, limit(400)));
    if (snap.empty) return;
    const batch = writeBatch(fs()!);
    snap.docs.forEach((item) => batch.delete(item.ref));
    await batch.commit();
  }
}

/**
 * What a deleted transaction is overwritten with. The smallest values validExpense accepts,
 * so older clients can still read, back up and roll back the row. Same as in firestore.rules.
 */
const CLEARED_EXPENSE_CONTENT = { amount: 0.01, note: '', dateMillis: 946684800000 };
const CLEAR_DELETED_PAGE_SIZE = 300;

/**
 * Remove the amount, note and date of transactions the user has deleted (PRIV-001). The row
 * stays, so other devices still learn of the deletion.
 *
 * `deleteFence` is written by every in-app deletion and removed here, so it marks what is
 * left to do: with nothing pending this costs one read. Rows the legacy backend flagged as
 * deleted have no fence and are never touched (see docs/maintenance.md).
 */
async function clearDeletedExpenses(userId: string): Promise<void> {
  const marked = await getDocsFromServer(query(
    expCol(userId), where('deleteFence.generation', '>=', ''), limit(CLEAR_DELETED_PAGE_SIZE),
  ));
  const deleted = marked.docs.filter((row) => row.data().deleted === true);
  if (deleted.length === 0) return;
  const batch = writeBatch(fs()!);
  for (const row of deleted) {
    batch.update(row.ref, {
      ...CLEARED_EXPENSE_CONTENT,
      idempotencyKey: deleteField(),
      cloudId: deleteField(),
      categoryCloudId: deleteField(),
      receiptImagePath: deleteField(),
      deleteFence: deleteField(),
    });
  }
  await batch.commit();
}

/**
 * Repair a bounded number of document-ID-ordered pages and persist the cursor after
 * each successful page. A transient/quota failure leaves the last durable cursor and
 * no terminal version, so the next launch retries rather than claiming completion.
 * deleteCategory and deduplicateCategories already reassign their own expenses
 * before dropping a category, which leaves this sweep to catch only rows stranded
 * by an interrupted delete — a one-time pass, plus the manual "Deduplicate"
 * action, covers that.
 *
 * Rules-rejected legacy rows are counted and reported as `complete_with_errors`; they
 * do not block later pages. `orphanScanVersion` is written only after the terminal page.
 */
const ORPHAN_PAGE_SIZE = 450;
const ORPHAN_PAGES_PER_RUN = 10;

async function sweepOrphanedExpenses(userId: string): Promise<void> {
  const markerRef = metaDoc(userId, DEDUPE_DOC);
  const initial = (await getDoc(markerRef)).data();
  let cursor = initial?.orphanRepairTargetVersion === ORPHAN_SCAN_VERSION &&
    typeof initial.orphanRepairCursorId === 'string'
    ? initial.orphanRepairCursorId : null;

  for (let page = 0; page < ORPHAN_PAGES_PER_RUN; page++) {
    const expectedCursor = cursor;
    const result = await repairOrphanPage(userId, cursor);
    const advanced = await runTransaction(fs()!, async (transaction) => {
      const latest = (await transaction.get(markerRef)).data();
      const sameGeneration = latest?.orphanRepairTargetVersion === ORPHAN_SCAN_VERSION;
      const latestCursor = sameGeneration && typeof latest?.orphanRepairCursorId === 'string'
        ? latest.orphanRepairCursorId : null;
      // Another device advanced this generation while this page was in flight.
      if (latestCursor !== expectedCursor) return false;
      const priorUnfixable = sameGeneration && typeof latest?.orphanRepairUnfixable === 'number'
        ? latest.orphanRepairUnfixable : 0;
      transaction.set(markerRef, result.complete ? {
        orphansScannedAt: now(),
        orphanScanVersion: ORPHAN_SCAN_VERSION,
        orphanRepairState: priorUnfixable + result.unfixable > 0 ? 'complete_with_errors' : 'complete',
        orphanRepairUnfixable: priorUnfixable + result.unfixable,
        orphanRepairUpdatedAt: now(),
        orphanRepairCursorId: deleteField(),
        orphanRepairTargetVersion: deleteField(),
        orphanRepairScanTruncated: deleteField(),
      } : {
        orphanRepairState: 'running',
        orphanRepairCursorId: result.nextCursor,
        orphanRepairTargetVersion: ORPHAN_SCAN_VERSION,
        orphanRepairUnfixable: priorUnfixable + result.unfixable,
        orphanRepairUpdatedAt: now(),
        orphanRepairScanTruncated: deleteField(),
      }, { merge: true });
      return true;
    });
    if (!advanced || result.complete) return;
    cursor = result.nextCursor;
  }
}

interface OrphanRepairPageResult {
  unfixable: number;
  complete: boolean;
  nextCursor: string | null;
}

/** Repair one restartable page; the caller advances its cursor only after this succeeds. */
async function repairOrphanPage(userId: string, cursor: string | null): Promise<OrphanRepairPageResult> {
  const catSnap = await getDocs(catCol(userId));
  const catIds = new Set(catSnap.docs.map((d) => d.id));
  if (catIds.size === 0) return { unfixable: 0, complete: true, nextCursor: null };
  const base = query(expCol(userId), orderBy(documentId()), limit(ORPHAN_PAGE_SIZE));
  const expSnap = await getDocs(cursor ? query(base, startAfter(cursor)) : base);
  const orphans = expSnap.docs.filter((d) => {
    const data = d.data();
    // Soft-deleted rows are filtered out of every read path and excluded from the
    // month total, so repointing them would only spend writes on rows nothing
    // reads. They are left exactly as they are — legacy data is tolerated here,
    // never rewritten and never destroyed (see docs/maintenance.md).
    if (data.deleted === true) return false;
    const cid = String(data.categoryId ?? '');
    return cid.length > 0 && !catIds.has(cid);
  });
  let unfixable = 0;
  if (orphans.length > 0) {
    await ensureUncategorizedCategory(userId);
    unfixable = await reassignExpenses(userId, orphans, UNCATEGORIZED_ID);
  }
  return {
    unfixable,
    complete: expSnap.size < ORPHAN_PAGE_SIZE,
    nextCursor: expSnap.docs.at(-1)?.id ?? null,
  };
}
