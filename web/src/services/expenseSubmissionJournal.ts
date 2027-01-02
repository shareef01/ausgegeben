import type { Expense } from '@/models/types';

const DB_NAME = 'ausgegeben-operations';
const DB_VERSION = 1;
const STORE_NAME = 'pendingExpenseSubmissions';
// Purely a cleanup grace period now — see the module doc comment below. An entry
// younger than this is left alone by reconciliation on the chance its write is still
// in flight; it is never reused to identify a submission, so lengthening or shortening
// this value cannot reintroduce or fix a correctness bug.
const ENTRY_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Identity here is a single submission *attempt*, never the semantic contents of an
 * expense. Two transactions with identical amount/category/note/type entered seconds
 * apart are two legitimate, independent records — hashing their content to find-or-reuse
 * a key (the previous design) silently collapsed the second into the first whenever a
 * crash left the first attempt's journal entry uncompleted. See DATA-1.
 *
 * Each explicit call to [beginExpenseSubmission] mints a fresh, random operation id and
 * persists it before Firestore is ever called. A genuine retry of that *same* attempt —
 * a transient-error retry still inside the same save() call, which still holds the
 * `PreparedExpenseSubmission` it already has — simply calls Firestore again with the
 * same id; nothing here needs to be re-consulted for that case, and `insertExpense`'s own
 * transactional "create only if this id's document doesn't already exist" check makes a
 * second attempt with the same id safely idempotent.
 *
 * The remaining gap is a real process/tab death between the Firestore write acknowledging
 * and this module's own `completeExpenseSubmission` running: the durable entry survives,
 * but the in-memory `PreparedExpenseSubmission` does not. [reconcilePendingExpenseSubmissions]
 * closes that gap without ever attempting a write of its own: it only checks whether the
 * operation's document already exists and, if so, forgets the now-redundant bookkeeping.
 *
 * An entry stays until the *server* has the transaction, not merely the device (SYNC-001).
 * On a trusted device it also holds the transaction's fields, so one that the server
 * refuses after a restart can be offered again: [findRefusedExpenseSubmissions] marks it
 * and it is kept until the user saves or discards it. Without Trusted Device no field
 * values are written here; such an entry is abandoned after the grace period.
 *
 * Edits and deletions of a stored transaction are kept the same way, each as an entry of its
 * own with a `change`. Their fields sit inside it, where an older app version, which would
 * offer any entry with `content` as a new transaction, does not look.
 */
export type SubmissionContent = Pick<
  Expense, 'amount' | 'dateMillis' | 'categoryId' | 'note' | 'transactionType'
>;

/** What an edit or a deletion did to a stored transaction. */
export interface ExpenseChange {
  expenseId: string;
  deleted: boolean;
  /** The fields an edit changed; empty for a deletion. */
  fields: (keyof SubmissionContent)[];
}

export interface RefusedSubmission {
  operationId: string;
  createdAt: number;
  /** The transaction as the user last saw it, including an edit's new values. */
  content: SubmissionContent;
  /** Absent for a transaction that is itself new. */
  change?: ExpenseChange;
}

interface JournalEntry {
  operationId: string;
  uid: string;
  createdAt: number;
  /** Only on a trusted device. */
  content?: SubmissionContent;
  /** Only on a trusted device. */
  change?: ExpenseChange & { content: SubmissionContent };
  /** The server does not have this transaction or change and never will without the user's help. */
  refused?: boolean;
}

export interface PreparedExpenseSubmission {
  operationId: string;
  /** False only when IndexedDB is unavailable; saving may continue memory-only. */
  durable: boolean;
}

let databasePromise: Promise<IDBDatabase> | null = null;

function openDatabase(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB is not available in this environment'));
  }
  if (databasePromise) return databasePromise;
  databasePromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'operationId' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Could not open operation journal'));
    request.onblocked = () => reject(new Error('Operation journal open blocked'));
  });
  databasePromise.catch(() => {
    databasePromise = null;
  });
  return databasePromise;
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('Operation journal transaction failed'));
    transaction.onabort = () => reject(transaction.error ?? new Error('Operation journal transaction aborted'));
  });
}

/**
 * Mint and durably persist a fresh operation id for one explicit user submission.
 *
 * Always creates a new id — this function never looks at the expense's field values and
 * never reuses a previous entry, so two calls always identify two distinct operations,
 * even given byte-identical payloads. Callers that need to retry the *same* operation
 * (e.g. a transient-error retry within the same save attempt) must keep the returned
 * `PreparedExpenseSubmission` and reuse it directly rather than calling this again.
 *
 * Pass `content` only when this device may store financial data (Trusted Device). Passing
 * an existing `operationId` replaces that entry.
 */
export async function beginExpenseSubmission(
  uid: string,
  content?: SubmissionContent,
  operationId: string = crypto.randomUUID(),
): Promise<PreparedExpenseSubmission> {
  return addEntry({ operationId, uid, createdAt: Date.now(), ...(content && { content }) });
}

/** Persist an edit or deletion before it is written. Only for a Trusted Device. */
export async function beginExpenseChange(
  uid: string,
  operationId: string,
  change: ExpenseChange,
  content: SubmissionContent,
): Promise<PreparedExpenseSubmission> {
  return addEntry({ operationId, uid, createdAt: Date.now(), change: { ...change, content } });
}

async function addEntry(entry: JournalEntry): Promise<PreparedExpenseSubmission> {
  const { operationId } = entry;
  try {
    const db = await openDatabase();
    const transaction = db.transaction(STORE_NAME, 'readwrite');
    const done = transactionDone(transaction);
    transaction.objectStore(STORE_NAME).put(entry);
    await done;
    return { operationId, durable: true };
  } catch (error) {
    // Storage-disabled/private environments should retain the old ability to save;
    // they lose crash recovery but do not lose the transaction itself.
    console.warn('[expenseSubmissionJournal] IndexedDB unavailable; using memory-only key', error);
    return { operationId, durable: false };
  }
}

/** Forget a submission's bookkeeping once its outcome (success or otherwise) is known. */
export async function completeExpenseSubmission(
  prepared: PreparedExpenseSubmission,
): Promise<void> {
  if (!prepared.durable) return;
  const db = await openDatabase();
  const transaction = db.transaction(STORE_NAME, 'readwrite');
  const done = transactionDone(transaction);
  transaction.objectStore(STORE_NAME).delete(prepared.operationId);
  await done;
}

async function readEntries(uid: string): Promise<JournalEntry[]> {
  const db = await openDatabase();
  const transaction = db.transaction(STORE_NAME, 'readonly');
  const done = transactionDone(transaction);
  const request = transaction.objectStore(STORE_NAME).getAll();
  await done;
  return (request.result as JournalEntry[]).filter((entry) => entry.uid === uid);
}

/** Change one entry in place; does nothing if it is already gone. */
async function changeEntry(
  operationId: string,
  change: (entry: JournalEntry) => JournalEntry | null,
): Promise<void> {
  const db = await openDatabase();
  const transaction = db.transaction(STORE_NAME, 'readwrite');
  const done = transactionDone(transaction);
  const store = transaction.objectStore(STORE_NAME);
  const request = store.get(operationId);
  request.onsuccess = () => {
    const entry = request.result as JournalEntry | undefined;
    if (!entry) return;
    const next = change(entry);
    if (next) store.put(next);
    else store.delete(operationId);
  };
  await done;
}

/** The save itself failed and the user was told, so the entry must not resurface later. */
export async function dropSubmissionContent(prepared: PreparedExpenseSubmission): Promise<void> {
  if (!prepared.durable) return;
  await changeEntry(prepared.operationId, ({ operationId, uid, createdAt }) => ({ operationId, uid, createdAt }));
}

/**
 * What is left of an `older` change once a `newer` one to the same transaction is saved, or
 * null for nothing: the newer values are what the user wants now.
 */
export function remainingChange(older: ExpenseChange, newer: ExpenseChange): ExpenseChange | null {
  if (older.expenseId !== newer.expenseId) return older;
  if (newer.deleted) return null;
  const fields = older.fields.filter((field) => !newer.fields.includes(field));
  return older.deleted || fields.length > 0 ? { ...older, fields } : null;
}

/** `operationId` is saved, so drop what it replaces from `uid`'s earlier changes. */
export async function supersedeExpenseChanges(uid: string, operationId: string, newer: ExpenseChange): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const entries = await readEntries(uid);
  const savedAt = entries.find((entry) => entry.operationId === operationId)?.createdAt ?? Date.now();
  for (const older of entries) {
    if (older.operationId === operationId || older.change?.expenseId !== newer.expenseId || older.createdAt > savedAt) continue;
    await changeEntry(older.operationId, (entry) => {
      const left = entry.change && remainingChange(entry.change, newer);
      return left ? { ...entry, change: { ...entry.change!, ...left } } : null;
    });
  }
}

/** The server refused a queued write. Without stored content there is nothing to keep. */
export async function markSubmissionRefused(prepared: PreparedExpenseSubmission): Promise<void> {
  if (!prepared.durable) return;
  await changeEntry(prepared.operationId, (entry) => (entry.content || entry.change ? { ...entry, refused: true } : null));
}

/** `uid`'s transactions and changes on this device that the server refused, oldest first. */
export async function listRefusedSubmissions(uid: string): Promise<RefusedSubmission[]> {
  if (typeof indexedDB === 'undefined') return [];
  return (await readEntries(uid))
    .flatMap(({ operationId, createdAt, content, change, refused }): RefusedSubmission[] => {
      if (!refused) return [];
      if (change) {
        const { content: shown, ...changed } = change;
        return [{ operationId, createdAt, content: shown, change: changed }];
      }
      return content ? [{ operationId, createdAt, content }] : [];
    })
    .sort((a, b) => a.createdAt - b.createdAt);
}

const SAVE_LOCK_PREFIX = 'ausgegeben-expense-save:';

/**
 * Run a save so that other tabs can tell it is still going on. The browser drops the lock
 * when the tab dies, which is what separates an interrupted save from an active one.
 */
export async function whileSavingExpense<T>(operationId: string, save: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  return locks ? await locks.request(SAVE_LOCK_PREFIX + operationId, save) : save();
}

async function savesInProgress(): Promise<Set<string>> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  const held = locks ? (await locks.query()).held ?? [] : [];
  return new Set(held.map(({ name }) => name ?? '').filter((name) => name.startsWith(SAVE_LOCK_PREFIX))
    .map((name) => name.slice(SAVE_LOCK_PREFIX.length)));
}

/**
 * Find transactions and changes saved here that the server does not have, and mark them refused.
 *
 * `drained` resolves once every write queued so far has been accepted or refused. The order
 * matters: a save that is not in progress when the locks are read has either failed, which
 * removed its content, or is part of what `drained` waits for. `onServer` must report only
 * what the server holds, and throw when it cannot ask; that entry is then left for later.
 */
export async function findRefusedExpenseSubmissions(
  uid: string,
  drained: () => Promise<void>,
  onServer: (
    operationId: string, change?: ExpenseChange & { content: SubmissionContent },
  ) => Promise<'stored' | 'absent' | 'pending'>,
): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const saved = (await readEntries(uid)).filter((entry) => entry.content || entry.change)
    .sort((a, b) => a.createdAt - b.createdAt);
  if (saved.length === 0) return;
  const active = await savesInProgress();
  await drained();
  for (const { operationId, change } of saved) {
    if (active.has(operationId)) continue;
    let state = await onServer(operationId, change);
    // Just after a page load, `drained` can return before the SDK has loaded this user's queue.
    for (let attempt = 0; state === 'pending' && attempt < 5; attempt++) {
      await drained();
      state = await onServer(operationId, change);
    }
    if (state === 'pending') continue; // Undecided: the next check asks again.
    const landed = state === 'stored';
    await changeEntry(operationId, (entry) => (landed ? null : { ...entry, refused: true }));
  }
}

/**
 * Resolve journal entries left behind by a process/tab death between a Firestore write
 * acknowledging and `completeExpenseSubmission` running.
 *
 * For each pending entry, `exists` is asked whether that exact operation's document is
 * already present server-side. If so, the write already succeeded — the entry is only
 * bookkeeping now and is removed. This function never attempts a write itself. An entry
 * whose write never reached the server is left alone; without stored content it is dropped
 * once it ages past the cleanup grace period, and with content it is never dropped here
 * (see findRefusedExpenseSubmissions). Either outcome is safe: a genuinely new,
 * later submission always mints its own fresh id via `beginExpenseSubmission` and can
 * never be matched against — let alone collapsed into — a leftover entry from here.
 */
export async function reconcilePendingExpenseSubmissions(
  uid: string,
  exists: (operationId: string) => Promise<boolean>,
): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  try {
    const db = await openDatabase();
    for (const entry of await readEntries(uid)) {
      if (entry.change) continue; // Not a new document; findRefusedExpenseSubmissions decides.
      const alreadyWritten = await exists(entry.operationId).catch(() => false);
      const stale = !entry.content && Date.now() - entry.createdAt > ENTRY_TTL_MS;
      if (!alreadyWritten && !stale) continue; // may still be genuinely in flight; leave it

      const writeTransaction = db.transaction(STORE_NAME, 'readwrite');
      const done = transactionDone(writeTransaction);
      writeTransaction.objectStore(STORE_NAME).delete(entry.operationId);
      await done;
    }
  } catch (error) {
    console.warn('[expenseSubmissionJournal] reconciliation failed', error);
  }
}

/**
 * Account sign-out/cleanup abandons opaque pending submissions for that account.
 *
 * Returns false when IndexedDB exists but the journal could not be purged, so account
 * cleanup can retry instead of reporting a clean sign-out. An environment without
 * IndexedDB has nothing durable to clear and is therefore a success.
 */
export async function clearExpenseSubmissionJournal(uid: string): Promise<boolean> {
  if (typeof indexedDB === 'undefined') return true;
  try {
    const db = await openDatabase();
    const transaction = db.transaction(STORE_NAME, 'readwrite');
    const done = transactionDone(transaction);
    const store = transaction.objectStore(STORE_NAME);
    const cursorRequest = store.openCursor();
    await new Promise<void>((resolve, reject) => {
      cursorRequest.onerror = () => reject(cursorRequest.error);
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor) {
          resolve();
          return;
        }
        if ((cursor.value as JournalEntry).uid === uid) cursor.delete();
        cursor.continue();
      };
    });
    await done;
    return true;
  } catch (error) {
    console.warn('[expenseSubmissionJournal] could not clear account journal', error);
    return false;
  }
}

export async function clearAllExpenseSubmissionJournalForTests(): Promise<void> {
  const db = await openDatabase();
  const transaction = db.transaction(STORE_NAME, 'readwrite');
  const done = transactionDone(transaction);
  transaction.objectStore(STORE_NAME).clear();
  await done;
}
