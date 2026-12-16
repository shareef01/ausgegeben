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
  where,
  type Firestore,
  type Unsubscribe,
} from 'firebase/firestore';
import type { Expense } from '@/models/types';
import { getFirebaseFirestore, getHistoryStorageConsent } from '@/services/firebase';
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
 * Replaces unbounded `onSnapshot(expenses)` listeners for All-Time views with:
 * 1. A per-UID in-memory corpus with IndexedDB checkpoints on trusted devices.
 * 2. A bounded, resumable `orderBy(documentId())` backfill (500 rows/page) checkpointed after
 *    every page so interruptions or Spark quota windows never restart from row 0.
 * 3. Live delta listeners for creates/edits (`updatedAt >= watermark`) and soft-deletes
 *    (`deleted == true`), plus automatic invalidation when `meta/restoreOperation` advances to
 *    a new terminal recovery generation (`COMPLETED` / `ROLLED_BACK`).
 * 4. Warm session retention across `This Month` <-> `All Time` period switches so toggling
 *    periods incurs zero Firestore reads.
 */

export const ALL_TIME_BACKFILL_PAGE_SIZE = 500;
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
  hasLegacyRowsWithoutUpdatedAt?: boolean;
}

export interface HistoryPersistence {
  load(uid: string): Promise<{ meta: HistoryMeta | null; expenses: Expense[] }>;
  savePage(
    uid: string,
    meta: HistoryMeta,
    upserts: readonly Expense[],
    deleteIds: readonly string[],
  ): Promise<void>;
  clear(uid: string): Promise<boolean>;
}

export interface AllTimeHistoryFaultHooks {
  pageSize?: number;
  beforeBackfillPage?: (afterId: string | null, pageIndex: number) => Promise<void> | void;
  onBackfillPage?: (count: number) => void;
}

export interface HistoryStatus {
  coverageComplete: boolean;
  verified: boolean;
  syncing: boolean;
  fromCache: boolean;
  hasPendingWrites: boolean;
  error: boolean;
  truncated: boolean;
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
      const [result] = await Promise.all([operation(tx), done]);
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

    async savePage(uid, meta, upserts, deleteIds) {
      try {
        await withTransaction('readwrite', tx => {
          tx.objectStore(META_STORE).put(meta);
          const store = tx.objectStore(EXPENSE_STORE);
          for (const expense of upserts) {
            store.put({ key: `${uid}:${expense.id}`, uid, expense: stripRuntimeFields(expense) } satisfies ExpenseRecord);
          }
          for (const id of deleteIds) store.delete(`${uid}:${id}`);
        });
      } catch {
        // The current session continues using its in-memory corpus.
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
  if (getHistoryStorageConsent() || typeof indexedDB === 'undefined') return Promise.resolve();
  if (pendingHistoryPurge) return pendingHistoryPurge;

  pendingHistoryPurge = new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(DB_NAME);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    // The browser keeps the deletion queued until the old connection closes.
    request.onblocked = () => reject(new Error('history_storage_clear_blocked'));
  }).finally(() => { pendingHistoryPurge = null; });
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
    async savePage(uid, meta, upserts, deleteIds) {
      metas.set(uid, { ...meta });
      let rows = rowsByUid.get(uid);
      if (!rows) {
        rows = new Map();
        rowsByUid.set(uid, rows);
      }
      for (const e of upserts) rows.set(e.id, stripRuntimeFields({ ...e }));
      for (const id of deleteIds) rows.delete(id);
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
  meta: HistoryMeta;
  subscribers: Set<Subscriber>;
  hydratedFromStore: boolean;
  backfillRunning: boolean;
  epoch: number;
  resetting: Promise<unknown> | null;
  hasError: boolean;
  deltaFromCache: boolean;
  receivedSnapshot: boolean;
  verified: boolean;
  hasPendingWrites: boolean;
  disposed: boolean;
  unsubDelta: Unsubscribe | null;
  unsubDeleted: Unsubscribe | null;
  unsubRecovery: Unsubscribe | null;
  deltaWatermark: number | null;
  faultHooks?: AllTimeHistoryFaultHooks;
}

const sessions = new Map<string, HistorySession>();

useAuthStore.subscribe((state, previous) => {
  const priorUid = previous.user?.uid;
  if (priorUid && state.user?.uid !== priorUid) disposeSession(priorUid);
});

function historyStatus(session: HistorySession): HistoryStatus {
  return {
    coverageComplete: session.meta.backfillComplete,
    verified: session.verified && !session.deltaFromCache && !session.hasError && !session.hasPendingWrites,
    syncing: !session.hasError && (!session.meta.backfillComplete || !session.receivedSnapshot),
    fromCache: session.deltaFromCache,
    hasPendingWrites: session.hasPendingWrites,
    error: session.hasError,
    truncated: false,
  };
}

function emit(session: HistorySession): void {
  if (session.disposed || session.subscribers.size === 0) return;
  const sorted = sortExpensesDesc(session.rows.values());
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
  session.verified = false;
  session.deltaFromCache = true;
  session.unsubDelta?.();
  session.unsubDeleted?.();
  session.unsubRecovery?.();
  session.unsubDelta = null;
  session.unsubDeleted = null;
  session.unsubRecovery = null;
  session.deltaWatermark = null;
}

function disposeSession(uid: string): void {
  const session = sessions.get(uid);
  if (!session) return;
  session.disposed = true;
  detachListeners(session);
  session.subscribers.clear();
  session.rows.clear();
  sessions.delete(uid);
}

async function readCurrentGeneration(db: Firestore, uid: string): Promise<string> {
  const ref = doc(db, 'users', uid, META_COLLECTION, RESTORE_OPERATION_DOC);
  try {
    const snap = await getDocFromServer(ref);
    return expenseRecoveryGeneration(snap.exists() ? snap.data() : undefined);
  } catch {
    try {
      const snap = await getDoc(ref);
      return expenseRecoveryGeneration(snap.exists() ? snap.data() : undefined);
    } catch {
      return '';
    }
  }
}

function attachDeltaListeners(session: HistorySession): void {
  if (!hasDemand(session)) return;
  const epoch = session.epoch;
  const current = () => isCurrent(session, epoch);
  const expCol = collection(session.db, 'users', session.uid, EXPENSES_COLLECTION);

  if (session.meta.hasLegacyRowsWithoutUpdatedAt) {
    if (!session.unsubDelta) {
      const legacyQuery = query(expCol, orderBy('dateMillis', 'desc'));
      session.unsubDelta = onSnapshot(
        legacyQuery,
        { includeMetadataChanges: true },
        snap => {
          if (!current()) return;
          session.deltaFromCache = snap.metadata.fromCache;
          session.receivedSnapshot = true;
          session.hasPendingWrites = snap.metadata.hasPendingWrites;
          session.hasError = false;
          session.rows.clear();
          const upserts: Expense[] = [];
          for (const d of snap.docs) {
            const data = d.data();
            if (data.deleted === true) continue;
            const expense: Expense = {
              ...(data as Expense),
              id: d.id,
              ...(d.metadata.hasPendingWrites ? { hasPendingWrites: true } : {}),
            };
            session.rows.set(d.id, expense);
            if (!d.metadata.hasPendingWrites) upserts.push(expense);
          }
          emit(session);
        },
        () => {
          if (!current()) return;
          session.hasError = true;
          session.deltaFromCache = true;
          emit(session);
        },
      );
    }
  } else if (session.deltaWatermark !== session.meta.watermarkUpdatedAt || !session.unsubDelta) {
    session.unsubDelta?.();
    session.deltaWatermark = session.meta.watermarkUpdatedAt;
    const deltaQuery = query(
      expCol,
      where('updatedAt', '>=', session.meta.watermarkUpdatedAt),
      orderBy('updatedAt', 'asc'),
    );
    session.unsubDelta = onSnapshot(
      deltaQuery,
      { includeMetadataChanges: true },
      snap => {
        if (!current()) return;
        session.deltaFromCache = snap.metadata.fromCache;
        session.receivedSnapshot = true;
        session.hasPendingWrites = snap.metadata.hasPendingWrites;
        session.hasError = false;
        const upserts: Expense[] = [];
        const deletes: string[] = [];
        let maxUpdated = session.meta.watermarkUpdatedAt;
        for (const change of snap.docChanges()) {
          if (change.type === 'removed') {
            if (session.rows.delete(change.doc.id)) deletes.push(change.doc.id);
          }
        }
        for (const d of snap.docs) {
          const data = d.data();
          const updatedAt = typeof data.updatedAt === 'number' ? data.updatedAt : 0;
          if (!d.metadata.hasPendingWrites && updatedAt > maxUpdated) {
            maxUpdated = updatedAt;
          }
          if (data.deleted === true) {
            if (session.rows.delete(d.id)) deletes.push(d.id);
          } else {
            const expense: Expense = {
              ...(data as Expense),
              id: d.id,
              ...(d.metadata.hasPendingWrites ? { hasPendingWrites: true } : {}),
            };
            session.rows.set(d.id, expense);
            if (!d.metadata.hasPendingWrites) upserts.push(expense);
          }
        }
        if (maxUpdated > session.meta.watermarkUpdatedAt) {
          session.meta = { ...session.meta, watermarkUpdatedAt: maxUpdated };
        }
        if (upserts.length > 0 || deletes.length > 0) {
          void session.persistence?.savePage(session.uid, session.meta, upserts, deletes);
        }
        emit(session);
      },
      () => {
        if (!current()) return;
        session.hasError = true;
        session.deltaFromCache = true;
        emit(session);
      },
    );
  }

  if (!session.unsubDeleted) {
    const deletedQuery = query(expCol, where('deleted', '==', true));
    session.unsubDeleted = onSnapshot(
      deletedQuery,
      { includeMetadataChanges: true },
      snap => {
        if (!current()) return;
        const removed: string[] = [];
        for (const d of snap.docs) {
          if (session.rows.delete(d.id)) removed.push(d.id);
        }
        if (removed.length > 0) {
          void session.persistence?.savePage(session.uid, session.meta, [], removed);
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
    session.unsubRecovery = onSnapshot(
      restoreRef,
      snap => {
        if (!current()) return;
        const data = snap.exists() ? snap.data() : undefined;
        const phase = data?.phase;
        if (phase !== 'COMPLETED' && phase !== 'ROLLED_BACK') return;
        const nextGen = expenseRecoveryGeneration(data);
        if (nextGen !== session.meta.recoveryGeneration) {
          void invalidateAndRescan(session, nextGen);
        }
      },
      () => {
        // Ignore recovery listener errors while offline.
      },
    );
  }
}

async function invalidateAndRescan(session: HistorySession, nextGeneration: string): Promise<void> {
  if (!hasDemand(session)) return;
  if (session.resetting) return;
  detachListeners(session);
  session.rows.clear();
  session.meta = {
    uid: session.uid,
    recoveryGeneration: nextGeneration,
    backfillAfterId: null,
    backfillComplete: false,
    watermarkUpdatedAt: 0,
  };
  session.hydratedFromStore = true;
  session.resetting = session.persistence?.clear(session.uid) ?? Promise.resolve();
  emit(session);
  try {
    await session.resetting;
  } finally {
    session.resetting = null;
    void runBackfill(session);
  }
}

async function runBackfill(session: HistorySession): Promise<void> {
  if (!hasDemand(session) || session.backfillRunning || session.resetting) return;
  if (session.hydratedFromStore && session.meta.backfillComplete) {
    attachDeltaListeners(session);
    return;
  }
  const epoch = session.epoch;
  const current = () => isCurrent(session, epoch);
  session.backfillRunning = true;
  try {
    if (!session.hydratedFromStore) {
      const loaded = await session.persistence?.load(session.uid);
      if (!current()) return;
      if (loaded?.meta && session.canHydrate()) {
        session.meta = loaded.meta;
        for (const expense of loaded.expenses) {
          session.rows.set(expense.id, expense);
        }
      }
      session.hydratedFromStore = true;
      emit(session);
    }

    if (!current()) return;
    const currentGen = await readCurrentGeneration(session.db, session.uid);
    if (!current()) return;
    if (currentGen !== session.meta.recoveryGeneration) {
      session.rows.clear();
      session.meta = {
        uid: session.uid,
        recoveryGeneration: currentGen,
        backfillAfterId: null,
        backfillComplete: false,
        watermarkUpdatedAt: 0,
      };
      await session.persistence?.clear(session.uid);
      if (!current()) return;
      emit(session);
    }

    const expCol = collection(session.db, 'users', session.uid, EXPENSES_COLLECTION);
    const pageSize = session.faultHooks?.pageSize ?? ALL_TIME_BACKFILL_PAGE_SIZE;
    let pageIndex = 0;

    while (!session.meta.backfillComplete && current()) {
      if (useAuthStore.getState().user?.uid !== session.uid) return;
      await session.faultHooks?.beforeBackfillPage?.(session.meta.backfillAfterId, pageIndex);
      if (!current()) return;
      const pageQuery = query(
        expCol,
        orderBy(documentId()),
        ...(session.meta.backfillAfterId ? [startAfter(session.meta.backfillAfterId)] : []),
        limit(pageSize),
      );
      const snap = await getDocsFromServer(pageQuery);
      if (!current()) return;
      session.faultHooks?.onBackfillPage?.(snap.docs.length);

      const upserts: Expense[] = [];
      const deletes: string[] = [];
      let maxUpdated = session.meta.watermarkUpdatedAt;
      let hasLegacy = session.meta.hasLegacyRowsWithoutUpdatedAt === true;
      for (const d of snap.docs) {
        const data = d.data();
        const hasUpdatedAt = typeof data.updatedAt === 'number';
        if (!hasUpdatedAt && data.deleted !== true) hasLegacy = true;
        const updatedAt = hasUpdatedAt ? data.updatedAt : 0;
        if (updatedAt > maxUpdated) maxUpdated = updatedAt;
        if (data.deleted === true) {
          session.rows.delete(d.id);
          deletes.push(d.id);
        } else {
          const expense: Expense = { ...(data as Expense), id: d.id };
          session.rows.set(d.id, expense);
          upserts.push(expense);
        }
      }

      const complete = snap.docs.length < pageSize;
      const nextAfterId = complete
        ? session.meta.backfillAfterId
        : snap.docs[snap.docs.length - 1].id;
      session.meta = {
        ...session.meta,
        backfillAfterId: nextAfterId,
        backfillComplete: complete,
        watermarkUpdatedAt: maxUpdated,
        hasLegacyRowsWithoutUpdatedAt: hasLegacy,
      };
      session.hasError = false;
      await session.persistence?.savePage(session.uid, session.meta, upserts, deletes);
      emit(session);
      pageIndex += 1;
    }

    if (current() && session.meta.backfillComplete) {
      attachDeltaListeners(session);
    }
  } catch {
    if (!current()) return;
    session.hasError = true;
    emit(session);
  } finally {
    session.backfillRunning = false;
    // A remount or recovery invalidation can supersede an in-flight one-shot
    // request. Start its replacement only when that request has settled.
    if (hasDemand(session) && session.epoch !== epoch) void runBackfill(session);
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
        epoch: 0,
        resetting: null,
        hasError: false,
        deltaFromCache: true,
        receivedSnapshot: false,
        verified: false,
        hasPendingWrites: false,
        disposed: false,
        unsubDelta: null,
        unsubDeleted: null,
        unsubRecovery: null,
        deltaWatermark: null,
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
      subscriber(sortExpensesDesc(session.rows.values()), session.hasError,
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
    if (!session || session.disposed || !session.meta.backfillComplete) return null;
    return sortExpensesDesc(session.rows.values());
  },

  /** Forces a fresh bounded rescan for `uid` (manual recovery / refresh action). */
  async refresh(uid: string): Promise<void> {
    const session = sessions.get(uid);
    if (!session || !hasDemand(session)) return;
    await invalidateAndRescan(session, session.meta.recoveryGeneration);
  },

  /** Clears all in-memory and persisted All-Time history for `uid`. */
  async clear(uid: string): Promise<boolean> {
    disposeSession(uid);
    if (testPersistence) return testPersistence.clear(uid);
    const consent = getHistoryStorageConsent();
    if (uid && consent) {
      return createIndexedDbHistoryPersistence(() => getHistoryStorageConsent() === consent).clear(uid);
    }
    try {
      await purgeUntrustedAllTimeHistory();
      return true;
    } catch {
      return false;
    }
  },

  /** Test-only: detach active in-memory sessions without wiping persistence (simulates reload). */
  resetInMemoryForTests(): void {
    for (const uid of Array.from(sessions.keys())) {
      disposeSession(uid);
    }
  },
};

export async function clearAllTimeHistory(uid: string): Promise<boolean> {
  return allTimeHistoryStore.clear(uid);
}
