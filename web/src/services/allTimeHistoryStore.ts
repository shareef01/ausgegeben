import {
  collection,
  doc,
  documentId,
  getDoc,
  getDocFromServer,
  getDocsFromServer,
  limit,
  onSnapshot,
  orderBy,
  query,
  startAfter,
  waitForPendingWrites,
  where,
  type DocumentData,
  type QuerySnapshot,
  type Firestore,
  type Unsubscribe,
} from 'firebase/firestore';
import type { Expense } from '@/models/types';
import { getFirebaseFirestore, getFirebaseOnlineFirestore, getHistoryStorageConsent, hasDeviceStorageGrant } from '@/services/firebase';
import { useAuthStore } from '@/services/authStore';
import {
  EXPENSES_COLLECTION,
  META_COLLECTION,
  RESTORE_OPERATION_DOC,
} from '@/repositories/firestorePaths';
import { expenseRecoveryGeneration } from '@/services/restoreOperation';

/**
 * Bounded, resumable All-Time expense history store (PE-11).
 *
 * Backfills resumable ID pages when needed. A bounded ID-ordered snapshot can
 * verify the entire ledger below its limit, including changes by older clients.
 * Larger histories use the existing incremental queries as an unverified preview.
 */

export const ALL_TIME_BACKFILL_PAGE_SIZE = 500;
export const ALL_TIME_VERIFICATION_LIMIT = 500;
export const HISTORY_RECONCILIATION_LIMIT = 30_000;
// Same-origin tabs share the budget for an explicit full check.
const RECONCILIATION_LOCK = 'ausgegeben-full-history-check';
const DB_NAME = 'ausgegeben-all-time-history-v1';
const DB_VERSION = 1;
const META_STORE = 'meta';
const EXPENSE_STORE = 'expenses';

export interface HistoryMeta {
  uid: string;
  recoveryGeneration: string;
  backfillAfterId: string | null;
  backfillComplete: boolean;
  watermarkUpdatedAt: number;
  verificationLimitExceeded?: boolean;
  hasLegacyRowsWithoutUpdatedAt?: boolean;
}

export interface HistoryPersistence {
  load(uid: string): Promise<{ meta: HistoryMeta | null; expenses: Expense[] }>;
  savePage(
    uid: string,
    meta: HistoryMeta,
    upserts: readonly Expense[],
    deleteIds: readonly string[],
    replaceAll?: boolean,
  ): Promise<boolean>;
  clear(uid: string): Promise<boolean>;
}

export interface AllTimeHistoryFaultHooks {
  pageSize?: number;
  beforeBackfillPage?: (afterId: string | null, pageIndex: number) => Promise<void> | void;
  onBackfillPage?: (count: number) => void;
}

type ReconciliationPhase = 'reading' | 'cancelled' | 'checked' | 'busy' | 'changed'
  | 'limit' | 'quota' | 'denied' | 'unavailable' | 'failed';

export interface HistoryStatus {
  coverageComplete: boolean;
  verified: boolean;
  syncing: boolean;
  fromCache: boolean;
  hasPendingWrites: boolean;
  error: boolean;
  truncated: boolean;
  reconciliation?: { phase: ReconciliationPhase | null; running: boolean; canStart: boolean };
}

export const initialHistoryStatus: HistoryStatus = {
  coverageComplete: false,
  verified: false,
  syncing: true,
  fromCache: true,
  hasPendingWrites: false,
  error: false,
  truncated: false,
};

type Subscriber = (items: Expense[], error: boolean, incomplete: boolean, status: HistoryStatus) => void;

interface ExpenseRecord {
  key: string;
  uid: string;
  expense: Expense;
}

function stripRuntimeFields(expense: Expense): Expense {
  const { hasPendingWrites, ...persisted } = expense;
  void hasPendingWrites;
  return persisted;
}

function sortExpensesDesc(items: Iterable<Expense>): Expense[] {
  return Array.from(items).sort((a, b) => {
    if (b.dateMillis !== a.dateMillis) return b.dateMillis - a.dateMillis;
    return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
  });
}

function openHistoryDb(allowed: () => boolean): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB unavailable'));
  }
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    let blocked = false;
    request.onupgradeneeded = () => {
      if (blocked || !allowed()) {
        request.transaction?.abort();
        return;
      }
      const db = request.result;
      if (!db.objectStoreNames.contains(META_STORE)) {
        db.createObjectStore(META_STORE, { keyPath: 'uid' });
      }
      if (!db.objectStoreNames.contains(EXPENSE_STORE)) {
        const store = db.createObjectStore(EXPENSE_STORE, { keyPath: 'key' });
        store.createIndex('byUid', 'uid', { unique: false });
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      if (blocked) db.close();
      else resolve(db);
    };
    request.onerror = () => reject(request.error ?? new Error('Could not open history store'));
    request.onblocked = () => {
      blocked = true;
      reject(new Error('History store open blocked'));
    };
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('History transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('History transaction aborted'));
  });
}

function reqResult<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('History request failed'));
  });
}

function createIndexedDbHistoryPersistence(allowed: () => boolean): HistoryPersistence {
  async function withTransaction<T>(
    mode: IDBTransactionMode,
    operation: (tx: IDBTransaction) => Promise<T> | T,
  ): Promise<T> {
    if (!allowed()) throw new Error('history_storage_disabled');
    const db = await openHistoryDb(allowed);
    try {
      // Opening the database can wait behind a revocation in another tab.
      if (!allowed()) throw new Error('history_storage_disabled');
      const tx = db.transaction([META_STORE, EXPENSE_STORE], mode);
      const done = txDone(tx);
      const work = Promise.resolve().then(() => operation(tx)).catch(error => {
        try {
          tx.abort();
        } catch {
          // A request failure may already have aborted the transaction.
        }
        throw error;
      });
      const [result] = await Promise.all([work, done]);
      return result;
    } finally {
      db.close();
    }
  }

  return {
    async load(uid) {
      try {
        return await withTransaction('readonly', async tx => {
          const [meta, records] = await Promise.all([
            reqResult(tx.objectStore(META_STORE).get(uid)) as Promise<HistoryMeta | undefined>,
            reqResult(tx.objectStore(EXPENSE_STORE).index('byUid').getAll(uid)) as Promise<ExpenseRecord[]>,
          ]);
          return { meta: meta ?? null, expenses: records.map(record => record.expense) };
        });
      } catch {
        return { meta: null, expenses: [] };
      }
    },

    async savePage(uid, meta, upserts, deleteIds, replaceAll) {
      try {
        await withTransaction('readwrite', async tx => {
          tx.objectStore(META_STORE).put(meta);
          const store = tx.objectStore(EXPENSE_STORE);
          if (replaceAll) {
            for (const key of await reqResult(store.index('byUid').getAllKeys(uid))) store.delete(key);
          }
          for (const expense of upserts) {
            store.put({ key: `${uid}:${expense.id}`, uid, expense: stripRuntimeFields(expense) } satisfies ExpenseRecord);
          }
          for (const id of deleteIds) store.delete(`${uid}:${id}`);
        });
        return true;
      } catch {
        return false;
      }
    },

    async clear(uid) {
      if (typeof indexedDB === 'undefined') return true;
      try {
        await withTransaction('readwrite', async tx => {
          tx.objectStore(META_STORE).delete(uid);
          const store = tx.objectStore(EXPENSE_STORE);
          const keys = await reqResult(store.index('byUid').getAllKeys(uid));
          for (const key of keys) store.delete(key);
        });
        return true;
      } catch {
        return false;
      }
    },
  };
}

let pendingHistoryPurge: Promise<void> | null = null;

/** Delete the derived cache, including old rows belonging to any account on this origin. */
export function purgeUntrustedAllTimeHistory(): Promise<void> {
  if (hasDeviceStorageGrant() || typeof indexedDB === 'undefined') return Promise.resolve();
  if (pendingHistoryPurge) return pendingHistoryPurge;

  let request: IDBOpenDBRequest;
  try {
    request = indexedDB.deleteDatabase(DB_NAME);
  } catch (error) {
    return Promise.reject(error);
  }
  pendingHistoryPurge = new Promise<void>((resolve, reject) => {
    const reportBlocked = () => {
      clearTimeout(watchdog);
      reject(new Error('history_storage_clear_blocked'));
    };
    // A connection can hold the delete open without the browser delivering onblocked.
    // Keep the original request in flight so retries don't enqueue further deletes.
    const watchdog = setTimeout(reportBlocked, 2_000);
    const settled = () => {
      clearTimeout(watchdog);
      pendingHistoryPurge = null;
    };
    request.onsuccess = () => {
      settled();
      resolve();
    };
    request.onerror = () => {
      settled();
      reject(request.error);
    };
    request.onblocked = reportBlocked;
  });
  return pendingHistoryPurge;
}

export function createMemoryHistoryPersistence(): HistoryPersistence {
  const metas = new Map<string, HistoryMeta>();
  const rowsByUid = new Map<string, Map<string, Expense>>();
  return {
    async load(uid) {
      const meta = metas.get(uid) ?? null;
      const rows = rowsByUid.get(uid);
      return {
        meta: meta ? { ...meta } : null,
        expenses: rows ? Array.from(rows.values()).map(e => ({ ...e })) : [],
      };
    },
    async savePage(uid, meta, upserts, deleteIds, replaceAll) {
      if (replaceAll) rowsByUid.delete(uid);
      metas.set(uid, { ...meta });
      let rows = rowsByUid.get(uid);
      if (!rows) {
        rows = new Map();
        rowsByUid.set(uid, rows);
      }
      for (const e of upserts) rows.set(e.id, stripRuntimeFields({ ...e }));
      for (const id of deleteIds) rows.delete(id);
      return true;
    },
    async clear(uid) {
      metas.delete(uid);
      rowsByUid.delete(uid);
      return true;
    },
  };
}

let testPersistence: HistoryPersistence | undefined;

export function setHistoryPersistenceForTests(custom?: HistoryPersistence): void {
  testPersistence = custom;
}

interface HistorySession {
  uid: string;
  db: Firestore;
  persistence: HistoryPersistence | null;
  canHydrate: () => boolean;
  rows: Map<string, Expense>;
  pendingRows: Map<string, Expense | null>;
  meta: HistoryMeta;
  subscribers: Set<Subscriber>;
  hydratedFromStore: boolean;
  backfillRunning: boolean;
  retryOnReconnect: boolean;
  epoch: number;
  scanGeneration: number;
  generationReadEpoch: number;
  resetting: Promise<unknown> | null;
  persistenceTail: Promise<void>;
  confirmedChange: number;
  reconciliation: ReconciliationPhase | null;
  reconcileOperation: { cancelled: boolean } | null;
  overVerificationLimit: boolean;
  recoveryVerified: boolean;
  hasError: boolean;
  deltaFromCache: boolean;
  receivedSnapshot: boolean;
  verified: boolean;
  hasPendingWrites: boolean;
  disposed: boolean;
  unsubDelta: Unsubscribe | null;
  unsubDeleted: Unsubscribe | null;
  unsubPrefix: Unsubscribe | null;
  legacyPrefixIds: Set<string> | null;
  legacyPrefixBoundary: string | null;
  unsubRecovery: Unsubscribe | null;
  faultHooks?: AllTimeHistoryFaultHooks;
}

const sessions = new Map<string, HistorySession>();
let reconnectGeneration = 0;

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    reconnectGeneration++;
    for (const session of sessions.values()) {
      if (session.retryOnReconnect && hasDemand(session)) void runBackfill(session);
    }
  });
}

useAuthStore.subscribe((state, previous) => {
  const priorUid = previous.user?.uid;
  if (priorUid && state.user?.uid !== priorUid) disposeSession(priorUid);
});

function historyStatus(session: HistorySession): HistoryStatus {
  return {
    coverageComplete: session.meta.backfillComplete,
    verified: session.verified && session.recoveryVerified && !session.deltaFromCache && !session.hasError && !session.hasPendingWrites,
    syncing: !session.hasError && (!session.meta.backfillComplete || !session.receivedSnapshot),
    fromCache: session.deltaFromCache,
    hasPendingWrites: session.hasPendingWrites,
    error: session.hasError,
    truncated: false,
    reconciliation: session.overVerificationLimit || session.reconciliation ? {
      phase: session.reconciliation,
      running: session.reconcileOperation !== null,
      canStart: canReconcile(session),
    } : undefined,
  };
}

function visibleRows(session: HistorySession): Expense[] {
  if (!session.pendingRows.size) return sortExpensesDesc(session.rows.values());
  const rows = new Map(session.rows);
  for (const [id, expense] of session.pendingRows) {
    if (expense) rows.set(id, expense);
    else rows.delete(id);
  }
  return sortExpensesDesc(rows.values());
}

function emit(session: HistorySession): void {
  if (session.disposed || session.subscribers.size === 0) return;
  const sorted = visibleRows(session);
  const status = historyStatus(session);
  const incomplete = !status.coverageComplete || status.fromCache || status.syncing;
  for (const cb of session.subscribers) {
    cb(sorted, session.hasError, incomplete, status);
  }
}

function hasDemand(session: HistorySession): boolean {
  return !session.disposed && session.subscribers.size > 0;
}

function isCurrent(session: HistorySession, epoch: number): boolean {
  return hasDemand(session) && session.epoch === epoch;
}

function detachListeners(session: HistorySession): void {
  session.epoch++;
  session.receivedSnapshot = false;
  session.recoveryVerified = false;
  session.verified = false;
  session.deltaFromCache = true;
  session.unsubDelta?.();
  session.unsubDeleted?.();
  session.unsubPrefix?.();
  session.unsubRecovery?.();
  session.unsubDelta = null;
  session.unsubDeleted = null;
  session.unsubPrefix = null;
  session.unsubRecovery = null;
}

function disposeSession(uid: string): void {
  const session = sessions.get(uid);
  if (!session) return;
  session.disposed = true;
  detachListeners(session);
  session.subscribers.clear();
  session.rows.clear();
  session.pendingRows.clear();
  sessions.delete(uid);
}

async function readCurrentGeneration(db: Firestore, uid: string): Promise<string | null> {
  const ref = doc(db, 'users', uid, META_COLLECTION, RESTORE_OPERATION_DOC);
  try {
    const snap = await getDocFromServer(ref);
    return expenseRecoveryGeneration(snap.exists() ? snap.data() : undefined);
  } catch {
    try {
      const snap = await getDoc(ref);
      return snap.exists() && !snap.metadata.hasPendingWrites ? expenseRecoveryGeneration(snap.data()) : null;
    } catch {
      return null;
    }
  }
}

function persist(
  session: HistorySession,
  operation: (storage: HistoryPersistence) => Promise<boolean>,
): Promise<void> {
  const write = session.persistenceTail.then(async () => {
    const storage = session.persistence;
    if (!storage || session.disposed) return;
    try {
      if (await operation(storage)) return;
    } catch {
      // A modeled or platform storage failure must leave the preceding checkpoint intact.
    }
    // A later cursor cannot be committed after a missing page.
    session.persistence = null;
  });
  session.persistenceTail = write;
  return write;
}

function savePage(session: HistorySession, upserts: Expense[], deletes: string[], replaceAll = false): Promise<void> {
  session.confirmedChange++;
  const meta = session.meta;
  return persist(session, storage => storage.savePage(session.uid, meta, upserts, deletes, replaceAll));
}

function sortsAfter(id: string, boundary: string): boolean {
  // Firestore compares IDs by UTF-8 bytes, equivalent to Unicode scalar order.
  for (let index = 0; index < Math.min(id.length, boundary.length);) {
    const left = id.codePointAt(index)!;
    const right = boundary.codePointAt(index)!;
    if (left !== right) return left > right;
    index += left > 0xffff ? 2 : 1;
  }
  return id.length > boundary.length;
}

function applyLegacyPrefix(
  session: HistorySession,
  snap: QuerySnapshot<DocumentData>,
  deferred: Set<string>,
): void {
  if (snap.metadata.fromCache || snap.metadata.hasPendingWrites) return;

  const upserts: Expense[] = [];
  const deletes = new Set<string>();
  const ids = new Set(snap.docs.map(row => row.id));
  const boundary = snap.docs[snap.size - 1].id;
  const previousBoundary = session.legacyPrefixBoundary;
  const expands = previousBoundary !== null && sortsAfter(boundary, previousBoundary);
  // An expanded window can prove the absence of an ID learned only from
  // backfill or hydration. Stable and contracting windows use the bounded set.
  const known = expands ? session.rows.keys() : session.legacyPrefixIds ?? session.rows.keys();
  for (const id of known) {
    if (!ids.has(id) && !sortsAfter(id, boundary)) deletes.add(id);
  }
  session.legacyPrefixIds = ids;
  session.legacyPrefixBoundary = boundary;
  for (const entry of snap.docs) {
    if (!deferred.has(entry.id)) continue;
    const data = entry.data();
    if (data.deleted === true) {
      deletes.add(entry.id);
    } else {
      const expense = { ...(data as Expense), id: entry.id };
      session.rows.set(entry.id, expense);
      upserts.push(expense);
    }
  }
  deferred.clear();
  for (const id of deletes) session.rows.delete(id);
  if (upserts.length || deletes.size) {
    void savePage(session, upserts, [...deletes]);
    emit(session);
  }
}

function attachDeltaListeners(session: HistorySession): void {
  if (!hasDemand(session)) return;
  const epoch = session.epoch;
  const current = () => isCurrent(session, epoch);
  const expCol = collection(session.db, 'users', session.uid, EXPENSES_COLLECTION);

  const ledgerQuery = query(expCol, orderBy(documentId()), limit(ALL_TIME_VERIFICATION_LIMIT + 1));
  if (session.rows.size > ALL_TIME_VERIFICATION_LIMIT) session.overVerificationLimit = true;
  if (!session.unsubPrefix) {
    let persistedSnapshot = false;
    let snapshotGeneration = 0;
    let lastConfirmedSize = 0;
    const deferredPrefixChanges = new Set<string>();
    session.unsubPrefix = onSnapshot(ledgerQuery, { includeMetadataChanges: true }, async snap => {
      if (!current()) return;
      const snapshot = ++snapshotGeneration;
      const exhaustive = snap.size <= ALL_TIME_VERIFICATION_LIMIT;
      if (session.overVerificationLimit) {
        for (const change of snap.docChanges({ includeMetadataChanges: true })) {
          deferredPrefixChanges.add(change.doc.id);
        }
      }
      const removesFromPrefix = !exhaustive && session.overVerificationLimit && (() => {
        const boundary = session.legacyPrefixBoundary;
        if (boundary === null ? session.rows.size > 0 : sortsAfter(snap.docs[snap.size - 1].id, boundary)) return true;
        if (snap.docChanges().some(change => change.type === 'removed')) return true;
        const observed = session.legacyPrefixIds;
        if (!observed || !deferredPrefixChanges.size) return false;
        const ids = new Set(snap.docs.map(row => row.id));
        return [...deferredPrefixChanges].some(id => observed.has(id) && !ids.has(id));
      })();
      if (!snap.metadata.fromCache && !snap.metadata.hasPendingWrites
        && (exhaustive || removesFromPrefix)) {
        if (session.verified && snap.size < lastConfirmedSize) {
          session.verified = false;
          session.receivedSnapshot = false;
          emit(session);
        }
        try {
          // A local hard delete can leave no pending document in the result.
          // Fence submitted local writes before promoting or persisting this target.
          await waitForPendingWrites(session.db);
        } catch {
          return; // Authentication changed before SDK acknowledgement.
        }
        if (!current() || snapshot !== snapshotGeneration) return;
        lastConfirmedSize = snap.size;
      }
      if (session.overVerificationLimit) {
        if (snap.metadata.fromCache || snap.metadata.hasPendingWrites || snap.size > ALL_TIME_VERIFICATION_LIMIT) {
          applyLegacyPrefix(session, snap, deferredPrefixChanges);
          return;
        }
        // This is a new exhaustive result. Old page promises and queued
        // approximation callbacks must not overwrite it.
        session.scanGeneration++;
        session.overVerificationLimit = false;
        session.legacyPrefixIds = null;
        session.legacyPrefixBoundary = null;
        session.unsubDelta?.();
        session.unsubDeleted?.();
        session.unsubDelta = null;
        session.unsubDeleted = null;
        persistedSnapshot = false;
      }
      session.deltaFromCache = snap.metadata.fromCache;
      session.receivedSnapshot = true;
      session.hasPendingWrites = snap.metadata.hasPendingWrites;
      session.hasError = false;
      session.verified = false;
      session.pendingRows.clear();
      if (snap.metadata.hasPendingWrites) {
        persistedSnapshot = false;
        for (const entry of snap.docs) {
          if (!entry.metadata.hasPendingWrites) continue;
          const data = entry.data();
          session.pendingRows.set(entry.id, data.deleted === true ? null
            : { ...(data as Expense), id: entry.id, hasPendingWrites: true });
        }
      }
      // The SDK cache may contain only a subset of the ledger. Keep the
      // hydrated corpus until the server confirms coverage.
      if (snap.metadata.fromCache || (snap.size > ALL_TIME_VERIFICATION_LIMIT && snap.metadata.hasPendingWrites)) {
        emit(session);
        return;
      }
      const rows = new Map<string, Expense>();
      let watermarkUpdatedAt = 0;
      let hasLegacyRowsWithoutUpdatedAt = false;
      for (const entry of snap.docs) {
        const data = entry.data();
        if (typeof data.updatedAt === 'number') watermarkUpdatedAt = Math.max(watermarkUpdatedAt, data.updatedAt);
        else if (data.deleted !== true) hasLegacyRowsWithoutUpdatedAt = true;
        if (entry.metadata.hasPendingWrites) {
          const previous = session.rows.get(entry.id);
          if (previous) rows.set(entry.id, previous);
        } else if (data.deleted !== true) {
          rows.set(entry.id, { ...(data as Expense), id: entry.id });
        }
      }
      if (snap.size > ALL_TIME_VERIFICATION_LIMIT) {
        session.overVerificationLimit = true;
        session.receivedSnapshot = false;
        session.legacyPrefixIds = new Set(snap.docs.map(row => row.id));
        session.legacyPrefixBoundary = snap.docs[snap.size - 1].id;
        // Reuse the server-confirmed ID prefix as page zero. The remaining
        // pages are provisional because older writers can change that prefix.
        session.rows = rows;
        session.meta = {
          ...session.meta, backfillAfterId: snap.docs[snap.size - 1].id,
          backfillComplete: false, verificationLimitExceeded: true, watermarkUpdatedAt, hasLegacyRowsWithoutUpdatedAt,
        };
        void savePage(session, Array.from(rows.values()), [], true);
        emit(session);
        void runBackfill(session);
        return;
      }
      session.rows = rows;
      session.verified = true;
      if (!snap.metadata.hasPendingWrites) {
        session.meta = {
          ...session.meta, backfillAfterId: null, backfillComplete: true,
          verificationLimitExceeded: false, watermarkUpdatedAt, hasLegacyRowsWithoutUpdatedAt,
        };
        const changes = snap.docChanges({ includeMetadataChanges: true });
        if (!persistedSnapshot || changes.length) {
          const upserts = persistedSnapshot
            ? changes.flatMap(({ doc }) => session.rows.get(doc.id) ?? [])
            : Array.from(session.rows.values());
          const deletes = persistedSnapshot ? changes.filter(({ doc }) => !session.rows.has(doc.id)).map(({ doc }) => doc.id) : [];
          void savePage(session, upserts, deletes, !persistedSnapshot);
          persistedSnapshot = true;
        }
      }
      emit(session);
    }, () => {
      if (!current() || session.overVerificationLimit) return;
      session.hasError = true;
      session.deltaFromCache = true;
      emit(session);
    });
  }

  if (session.overVerificationLimit && !session.unsubDelta) {
    const deltaQuery = query(
      expCol,
      where('updatedAt', '>=', session.meta.watermarkUpdatedAt),
      orderBy('updatedAt', 'asc'),
    );
    const previousDeltaIds = new Set<string>();
    const pendingRemovals = new Set<string>();
    let deltaSnapshot = 0;
    session.unsubDelta = onSnapshot(
      deltaQuery,
      { includeMetadataChanges: true },
      snap => {
        if (!current() || !session.overVerificationLimit) return;
        const sequence = ++deltaSnapshot;
        session.deltaFromCache = snap.metadata.fromCache;
        session.receivedSnapshot = true;
        session.hasPendingWrites = snap.metadata.hasPendingWrites;
        session.hasError = false;
        session.pendingRows.clear();
        for (const entry of snap.docs) {
          if (!entry.metadata.hasPendingWrites) continue;
          const data = entry.data();
          session.pendingRows.set(entry.id, data.deleted === true ? null
            : { ...(data as Expense), id: entry.id, hasPendingWrites: true });
        }
        if (!snap.metadata.fromCache && !snap.metadata.hasPendingWrites) {
          const upserts: Expense[] = [];
          const deletes: string[] = [];
          let maxUpdated = session.meta.watermarkUpdatedAt;
          const ids = new Set(snap.docs.map(entry => entry.id));
          for (const id of previousDeltaIds) {
            if (!ids.has(id)) pendingRemovals.add(id);
          }
          previousDeltaIds.clear();
          for (const entry of snap.docs) {
            pendingRemovals.delete(entry.id);
            previousDeltaIds.add(entry.id);
            const data = entry.data();
            if (typeof data.updatedAt === 'number') maxUpdated = Math.max(maxUpdated, data.updatedAt);
            if (data.deleted === true) {
              session.rows.delete(entry.id);
              deletes.push(entry.id);
            } else {
              const expense = { ...(data as Expense), id: entry.id };
              session.rows.set(entry.id, expense);
              upserts.push(expense);
            }
          }
          if (maxUpdated > session.meta.watermarkUpdatedAt) {
            session.meta = { ...session.meta, watermarkUpdatedAt: maxUpdated };
          }
          if (upserts.length || deletes.length) void savePage(session, upserts, deletes);

          // A delta target can lose a document because its revision moved below
          // the query floor. Only an acknowledged point read proves hard deletion.
          for (const id of pendingRemovals) {
            if (!session.rows.has(id)) {
              pendingRemovals.delete(id);
              continue;
            }
            void waitForPendingWrites(session.db).then(() => {
              if (sequence !== deltaSnapshot || !current() || !session.overVerificationLimit) return;
              return getDocFromServer(doc(expCol, id)).then(result => {
                if (sequence !== deltaSnapshot || !current() || !session.overVerificationLimit
                  || result.metadata.hasPendingWrites) return;
                pendingRemovals.delete(id);
                const data = result.data();
                if (!data || data.deleted === true) {
                  session.rows.delete(id);
                  void savePage(session, [], [id]);
                } else {
                  const expense = { ...(data as Expense), id };
                  session.rows.set(id, expense);
                  void savePage(session, [expense], []);
                }
                emit(session);
              });
            }).catch(() => { /* Keep the last confirmed row for a later snapshot. */ });
          }
        }
        emit(session);
      },
      () => {
        if (!current() || !session.overVerificationLimit) return;
        session.hasError = true;
        session.deltaFromCache = true;
        emit(session);
      },
    );
  }

  if (session.overVerificationLimit && !session.unsubDeleted) {
    const deletedQuery = query(expCol, where('deleted', '==', true));
    session.unsubDeleted = onSnapshot(
      deletedQuery,
      { includeMetadataChanges: true },
      snap => {
        if (!current() || !session.overVerificationLimit
          || snap.metadata.fromCache || snap.metadata.hasPendingWrites) return;
        const removed: string[] = [];
        for (const entry of snap.docs) {
          if (session.rows.delete(entry.id)) removed.push(entry.id);
        }
        if (removed.length > 0) {
          void savePage(session, [], removed);
          emit(session);
        }
      },
      () => {
        // Non-fatal: delta listener tracks overall error state.
      },
    );
  }

  if (!session.unsubRecovery) {
    const restoreRef = doc(session.db, 'users', session.uid, META_COLLECTION, RESTORE_OPERATION_DOC);
    session.unsubRecovery = onSnapshot(restoreRef, { includeMetadataChanges: true }, snap => {
      if (!current()) return;
      const data = snap.exists() ? snap.data() : undefined;
      const phase = data?.phase;
      const terminal = phase === 'COMPLETED' || phase === 'ROLLED_BACK';
      session.recoveryVerified = !snap.metadata.fromCache && !snap.metadata.hasPendingWrites && (!data || terminal);
      const nextGen = expenseRecoveryGeneration(data);
      if (session.recoveryVerified && nextGen !== session.meta.recoveryGeneration) {
        void invalidateAndRescan(session, nextGen);
      } else {
        emit(session);
      }
    }, () => {
      if (!current()) return;
      session.recoveryVerified = false;
      emit(session);
    });
  }
}

async function invalidateAndRescan(session: HistorySession, nextGeneration: string): Promise<void> {
  if (!hasDemand(session)) return;
  if (session.resetting) return;
  detachListeners(session);
  session.overVerificationLimit = false;
  session.legacyPrefixIds = null;
  session.legacyPrefixBoundary = null;
  session.rows.clear();
  session.pendingRows.clear();
  session.hasError = false;
  session.meta = {
    uid: session.uid,
    recoveryGeneration: nextGeneration,
    backfillAfterId: null,
    backfillComplete: false,
    watermarkUpdatedAt: 0,
  };
  session.hydratedFromStore = true;
  session.resetting = persist(session, storage => storage.clear(session.uid));
  emit(session);
  try {
    await session.resetting;
  } finally {
    session.resetting = null;
    void runBackfill(session);
  }
}

type OnlineHistoryReader = NonNullable<Awaited<ReturnType<typeof getFirebaseOnlineFirestore>>>;

function readOnlineHistoryPage(reader: OnlineHistoryReader, uid: string, afterId: string | null, size: number) {
  const { sdk, db } = reader;
  return sdk.getDocs(sdk.query(
    sdk.collection(db, 'users', uid, EXPENSES_COLLECTION),
    sdk.orderBy(sdk.documentId()),
    ...(afterId ? [sdk.startAfter(afterId)] : []),
    sdk.limit(size),
  ));
}

function canReconcile(session: HistorySession): boolean {
  return hasDemand(session) && session.overVerificationLimit && session.meta.backfillComplete
    && session.recoveryVerified && session.receivedSnapshot && !session.deltaFromCache
    && !session.hasPendingWrites && !session.resetting && !session.backfillRunning
    && !session.reconcileOperation && !useAuthStore.getState().endingSession;
}

async function reconcileHistory(session: HistorySession): Promise<void> {
  if (!canReconcile(session)) return;
  const operation = { cancelled: false };
  const epoch = session.epoch;
  const consent = getHistoryStorageConsent();
  const current = () => isCurrent(session, epoch) && !operation.cancelled
    && !useAuthStore.getState().endingSession
    && useAuthStore.getState().user?.uid === session.uid
    && getHistoryStorageConsent() === consent;
  session.reconcileOperation = operation;
  session.reconciliation = 'reading';
  emit(session);

  async function check(): Promise<ReconciliationPhase> {
    if (!current()) return 'changed';
    const reader = await getFirebaseOnlineFirestore(session.uid, session.db.app);
    if (!reader || !current()) return 'changed';
    const { sdk, db } = reader;
    const recoveryRef = sdk.doc(db, 'users', session.uid, META_COLLECTION, RESTORE_OPERATION_DOC);
    const safeGeneration = async () => {
      const row = (await sdk.getDoc(recoveryRef)).data();
      if (row && row.phase !== 'COMPLETED' && row.phase !== 'ROLLED_BACK') return null;
      return expenseRecoveryGeneration(row);
    };

    const generation = await safeGeneration();
    if (!current() || generation === null || generation !== session.meta.recoveryGeneration) return 'changed';
    const changeAtStart = session.confirmedChange;
    // One server-only query, without a local write overlay or page-to-page read times.
    // The sentinel proves whether the result covers the collection, including tombstones.
    const snapshot = await readOnlineHistoryPage(reader, session.uid, null, HISTORY_RECONCILIATION_LIMIT + 1);
    if (!current()) return 'changed';
    if (snapshot.size > HISTORY_RECONCILIATION_LIMIT) return 'limit';
    if (await safeGeneration() !== generation || !current() || session.hasPendingWrites
      || session.confirmedChange !== changeAtStart) return 'changed';

    const rows = new Map<string, Expense>();
    let watermarkUpdatedAt = 0;
    let hasLegacyRowsWithoutUpdatedAt = false;
    for (const entry of snapshot.docs) {
      const data = entry.data();
      if (typeof data.updatedAt === 'number') watermarkUpdatedAt = Math.max(watermarkUpdatedAt, data.updatedAt);
      else if (data.deleted !== true) hasLegacyRowsWithoutUpdatedAt = true;
      if (data.deleted !== true) rows.set(entry.id, { ...(data as Expense), id: entry.id });
    }

    detachListeners(session);
    session.rows = rows;
    session.pendingRows.clear();
    session.hasError = false;
    session.hasPendingWrites = false;
    session.overVerificationLimit = snapshot.size > ALL_TIME_VERIFICATION_LIMIT;
    session.legacyPrefixIds = null;
    session.legacyPrefixBoundary = null;
    session.meta = {
      uid: session.uid,
      recoveryGeneration: generation,
      backfillAfterId: null,
      backfillComplete: true,
      watermarkUpdatedAt,
      verificationLimitExceeded: session.overVerificationLimit,
      hasLegacyRowsWithoutUpdatedAt,
    };
    void savePage(session, Array.from(rows.values()), [], true);
    attachDeltaListeners(session);
    return 'checked';
  }

  try {
    const locks = globalThis.navigator?.locks;
    const result = locks
      ? await locks.request(RECONCILIATION_LOCK, { ifAvailable: true }, lock => lock ? check() : 'busy')
      : 'unavailable';
    if (!operation.cancelled) session.reconciliation = result;
  } catch (error) {
    if (!operation.cancelled) {
      const code = (error as { code?: string } | null)?.code;
      session.reconciliation = code === 'resource-exhausted' ? 'quota'
        : code === 'permission-denied' || code === 'unauthenticated' ? 'denied' : 'failed';
    }
  } finally {
    session.reconcileOperation = null;
    emit(session);
  }
}

async function runBackfill(session: HistorySession): Promise<void> {
  if (!hasDemand(session) || session.backfillRunning || session.resetting) return;
  if (session.hydratedFromStore && session.meta.backfillComplete) {
    attachDeltaListeners(session);
    return;
  }
  const epoch = session.epoch;
  const generation = session.scanGeneration;
  const current = () => isCurrent(session, epoch) && session.scanGeneration === generation;
  const startedAtReconnect = reconnectGeneration;
  session.backfillRunning = true;
  session.retryOnReconnect = false;
  try {
    if (!session.hydratedFromStore) {
      const loaded = await session.persistence?.load(session.uid);
      if (!current()) return;
      if (loaded?.meta && session.canHydrate()) {
        session.meta = loaded.meta;
        session.overVerificationLimit = loaded.meta.verificationLimitExceeded ?? loaded.expenses.length > ALL_TIME_VERIFICATION_LIMIT;
        for (const expense of loaded.expenses) {
          session.rows.set(expense.id, expense);
        }
      }
      session.hydratedFromStore = true;
      emit(session);
    }

    if (!current()) return;
    const currentGen = session.generationReadEpoch === epoch ? null : await readCurrentGeneration(session.db, session.uid);
    if (!current()) return;
    if (currentGen !== null) session.generationReadEpoch = epoch;
    if (currentGen !== null && currentGen !== session.meta.recoveryGeneration) {
      session.rows.clear();
      session.meta = {
        uid: session.uid,
        recoveryGeneration: currentGen,
        backfillAfterId: null,
        backfillComplete: false,
        watermarkUpdatedAt: 0,
      };
      await persist(session, storage => storage.clear(session.uid));
      if (!current()) return;
      emit(session);
    }

    if (!session.faultHooks && !session.meta.backfillAfterId && !session.rows.size && !session.overVerificationLimit) {
      attachDeltaListeners(session);
      return;
    }

    const expCol = collection(session.db, 'users', session.uid, EXPENSES_COLLECTION);
    const pageSize = session.faultHooks?.pageSize ?? ALL_TIME_BACKFILL_PAGE_SIZE;
    // Test hooks exercise the existing SDK pending-write and checkpoint seams. Browser
    // traversal uses the authenticated online-only reader and persists our own checkpoint.
    const reader = session.faultHooks ? null : await getFirebaseOnlineFirestore(session.uid, session.db.app);
    if (!current()) return;
    let pageIndex = 0;
    let nextPreviewSize = Math.max(pageSize, session.rows.size * 2);

    while (!session.meta.backfillComplete && current()) {
      if (useAuthStore.getState().user?.uid !== session.uid) return;
      await session.faultHooks?.beforeBackfillPage?.(session.meta.backfillAfterId, pageIndex);
      if (!current()) return;
      const afterId = session.meta.backfillAfterId;
      // The full-SDK fallback is also used when only a test Firestore is configured.
      const page = reader
        ? await readOnlineHistoryPage(reader, session.uid, afterId, pageSize)
        : await getDocsFromServer(query(
          expCol, orderBy(documentId()), ...(afterId ? [startAfter(afterId)] : []), limit(pageSize),
        ));
      if (!current()) return;
      session.faultHooks?.onBackfillPage?.(page.docs.length);

      const upserts: Expense[] = [];
      const deletes: string[] = [];
      let maxUpdated = session.meta.watermarkUpdatedAt;
      let hasLegacyRowsWithoutUpdatedAt = session.meta.hasLegacyRowsWithoutUpdatedAt === true;
      for (const d of page.docs) {
        const data = d.data();
        const updatedAt = typeof data.updatedAt === 'number' ? data.updatedAt : 0;
        if (updatedAt > maxUpdated) maxUpdated = updatedAt;
        if (typeof data.updatedAt !== 'number' && data.deleted !== true) hasLegacyRowsWithoutUpdatedAt = true;
        if (data.deleted === true) {
          session.rows.delete(d.id);
          deletes.push(d.id);
        } else {
          const expense: Expense = { ...(data as Expense), id: d.id };
          session.rows.set(d.id, expense);
          upserts.push(expense);
        }
      }

      const complete = page.docs.length < pageSize;
      const nextAfterId = complete
        ? session.meta.backfillAfterId
        : page.docs[page.docs.length - 1].id;
      session.meta = {
        ...session.meta,
        backfillAfterId: nextAfterId,
        backfillComplete: complete,
        watermarkUpdatedAt: maxUpdated,
        verificationLimitExceeded: session.overVerificationLimit || session.rows.size > ALL_TIME_VERIFICATION_LIMIT,
        hasLegacyRowsWithoutUpdatedAt,
      };
      session.hasError = false;
      if (('metadata' in page && page.metadata.hasPendingWrites)) {
        session.hasPendingWrites = true;
        session.persistence = null;
      } else {
        await savePage(session, upserts, deletes);
      }
      if (complete || session.rows.size >= nextPreviewSize) {
        emit(session);
        nextPreviewSize = Math.max(nextPreviewSize * 2, session.rows.size * 2);
      }
      pageIndex += 1;
    }

    if (current() && session.meta.backfillComplete) {
      attachDeltaListeners(session);
    }
  } catch (error) {
    if (!current()) return;
    const code = (error as { code?: string } | null)?.code;
    // Lite reports a browser-aborted fetch as "unknown". Treat it as a
    // transport failure only when the browser actually went offline or reconnected.
    const networkChanged = globalThis.navigator?.onLine === false || reconnectGeneration !== startedAtReconnect;
    session.retryOnReconnect = code === 'unavailable' || code === 'deadline-exceeded'
      || (code === 'unknown' && networkChanged);
    session.hasError = true;
    emit(session);
  } finally {
    session.backfillRunning = false;
    // A remount or recovery invalidation can supersede an in-flight one-shot
    // request. Start its replacement only when that request has settled.
    if (hasDemand(session) && (session.epoch !== epoch
      || (session.scanGeneration !== generation && !session.meta.backfillComplete)
      || (session.retryOnReconnect && reconnectGeneration !== startedAtReconnect))) void runBackfill(session);
  }
}

export const allTimeHistoryStore = {
  /**
   * Subscribe to the complete All-Time expense corpus for `uid`.
   * Keeps the hydrated corpus warm across period switches (`This Month` <-> `All Time`).
   */
  subscribe(
    uid: string,
    cb: Subscriber,
    faultHooks?: AllTimeHistoryFaultHooks,
  ): Unsubscribe {
    const db = getFirebaseFirestore();
    if (!db || !uid || useAuthStore.getState().user?.uid !== uid) {
      cb([], !db, true, { ...initialHistoryStatus, syncing: false, error: !db });
      return () => {};
    }
    // Dispose any stale session belonging to a different account.
    for (const existingUid of Array.from(sessions.keys())) {
      if (existingUid !== uid) disposeSession(existingUid);
    }
    let session = sessions.get(uid);
    if (!session || session.db !== db) {
      if (session) disposeSession(uid);
      const consent = getHistoryStorageConsent();
      const canHydrate = () => useAuthStore.getState().user?.uid === uid
        && (testPersistence !== undefined || (consent !== null && getHistoryStorageConsent() === consent));
      session = {
        uid,
        db,
        persistence: testPersistence ?? (consent ? createIndexedDbHistoryPersistence(canHydrate) : null),
        canHydrate,
        rows: new Map(),
        pendingRows: new Map(),
        meta: {
          uid,
          recoveryGeneration: '',
          backfillAfterId: null,
          backfillComplete: false,
          watermarkUpdatedAt: 0,
        },
        subscribers: new Set(),
        hydratedFromStore: false,
        backfillRunning: false,
        retryOnReconnect: false,
        epoch: 0,
        scanGeneration: 0,
        generationReadEpoch: -1,
        resetting: null,
        persistenceTail: Promise.resolve(),
        confirmedChange: 0,
        reconciliation: null,
        reconcileOperation: null,
        overVerificationLimit: false,
        recoveryVerified: false,
        hasError: false,
        deltaFromCache: true,
        receivedSnapshot: false,
        verified: false,
        hasPendingWrites: false,
        disposed: false,
        unsubDelta: null,
        unsubDeleted: null,
        unsubPrefix: null,
        legacyPrefixIds: null,
        legacyPrefixBoundary: null,
        unsubRecovery: null,
        faultHooks,
      };
      sessions.set(uid, session);
    } else if (faultHooks) {
      session.faultHooks = faultHooks;
    }

    const activeSession = session;
    const subscriber: Subscriber = (...args) => cb(...args);
    session.subscribers.add(subscriber);

    if (session.hydratedFromStore) {
      subscriber(visibleRows(session), session.hasError,
        !session.meta.backfillComplete || session.deltaFromCache, historyStatus(session));
    }
    void runBackfill(session);

    return () => {
      if (!activeSession.subscribers.delete(subscriber)) return;
      if (!activeSession.subscribers.size) detachListeners(activeSession);
    };
  },

  /** Returns the complete untruncated corpus if already hydrated for `uid`, else null. */
  getCompleteCorpus(uid: string): Expense[] | null {
    const session = sessions.get(uid);
    if (!session || !hasDemand(session) || !historyStatus(session).verified) return null;
    return sortExpensesDesc(session.rows.values());
  },

  /** Reconnects active targets or resumes an interrupted scan without erasing offline history. */
  refresh(uid: string): void {
    const session = sessions.get(uid);
    if (!session || !hasDemand(session) || session.resetting || session.backfillRunning || session.reconcileOperation) return;
    detachListeners(session);
    session.hasError = false;
    emit(session);
    void runBackfill(session);
  },

  async reconcile(uid: string): Promise<void> {
    const session = sessions.get(uid);
    if (session) await reconcileHistory(session);
  },

  cancelReconciliation(uid: string): void {
    const session = sessions.get(uid);
    if (!session?.reconcileOperation) return;
    session.reconcileOperation.cancelled = true;
    session.reconciliation = 'cancelled';
    emit(session);
  },

  /** Clears all in-memory and persisted All-Time history for `uid`. */
  async clear(uid: string): Promise<boolean> {
    disposeSession(uid);
    if (testPersistence) return testPersistence.clear(uid);
    if (uid && hasDeviceStorageGrant()) {
      return createIndexedDbHistoryPersistence(hasDeviceStorageGrant).clear(uid);
    }
    try {
      await purgeUntrustedAllTimeHistory();
      return true;
    } catch {
      return false;
    }
  },

};

/** Detach active in-memory sessions without wiping persistence in emulator tests. */
export function resetHistorySessionsForTests(): void {
  for (const uid of sessions.keys()) disposeSession(uid);
}

export async function clearAllTimeHistory(uid: string): Promise<boolean> {
  return allTimeHistoryStore.clear(uid);
}
