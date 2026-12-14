// Run from web under firebase emulators:exec --only firestore with a demo project.
// This isolates the SDK's transport from rendering and uses only a synthetic ledger.
import assert from 'node:assert/strict';
import { deleteApp, initializeApp } from 'firebase/app';
import {
  collection, connectFirestoreEmulator, documentId, getDocsFromServer, getFirestore,
  limit, onSnapshot, orderBy, query, startAfter,
} from 'firebase/firestore';

const match = /^127\.0\.0\.1:(\d+)$/.exec(process.env.FIRESTORE_EMULATOR_HOST ?? '');
assert(match, 'Start a loopback Firestore emulator and set FIRESTORE_EMULATOR_HOST');
const projectId = process.env.GCLOUD_PROJECT;
assert(projectId?.startsWith('demo-'), 'Use a demo-only project');
const endpoint = `http://${match[0]}/v1/projects/${projectId}/databases/(default)/documents`;
const prefix = `projects/${projectId}/databases/(default)/documents`;
const pageSize = 400;
const sizes = process.argv.slice(2).map(Number);
assert(sizes.length && sizes.every(n => [100, 1_000, 10_000, 30_000].includes(n)));

async function seed(uid, size) {
  for (let first = 0; first < size; first += pageSize) {
    const writes = Array.from({ length: Math.min(pageSize, size - first) }, (_, index) => {
      const row = first + index;
      return {
        update: {
          name: `${prefix}/users/${uid}/expenses/synthetic-${row}`,
          fields: {
            dateMillis: { integerValue: String(1_700_000_000_000 + Math.floor(row / 5)) },
            amount: { integerValue: '1' },
            note: { stringValue: row === 0 ? 'oldest match' : 'synthetic' },
          },
        },
      };
    });
    const res = await fetch(`${endpoint}:batchWrite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer owner' },
      body: JSON.stringify({ writes }),
    });
    assert(res.ok, `Synthetic fixture rejected with HTTP ${res.status}`);
    const data = await res.json();
    assert(data.status.every(status => !status.code), 'A synthetic write was rejected');
  }
}

async function pagedRead(expenses) {
  let total = 0;
  let rows = 0;
  let queries = 0;
  let seenMatch = false;
  let cursor;
  const start = performance.now();
  for (;;) {
    const ordered = [orderBy('dateMillis', 'desc'), orderBy(documentId(), 'desc')];
    const page = await getDocsFromServer(query(expenses, ...ordered, ...(cursor ? [startAfter(cursor)] : []), limit(pageSize)));
    queries++;
    for (const row of page.docs) {
      rows++;
      total += row.get('amount');
      seenMatch ||= row.get('note') === 'oldest match';
    }
    if (page.size < pageSize) break;
    cursor = page.docs.at(-1);
  }
  return { rows, total, seenMatch, queries, ms: Math.round(performance.now() - start) };
}

async function listenOnce(expenses, size) {
  const start = performance.now();
  let resolve;
  const result = new Promise(done => { resolve = done; });
  const timer = setTimeout(() => resolve({ state: 'timeout' }), 15_000);
  const stop = onSnapshot(query(expenses, orderBy('dateMillis', 'desc')),
    { includeMetadataChanges: true },
    snap => {
      if (!snap.metadata.fromCache) resolve({ state: snap.size === size ? 'complete' : 'partial', rows: snap.size });
    },
    error => resolve({ state: 'error', code: error.code }));
  try {
    return { ...await result, ms: Math.round(performance.now() - start) };
  } finally {
    clearTimeout(timer);
    stop();
  }
}

for (const size of sizes) {
  const uid = `history-${size}-${Date.now()}`;
  await seed(uid, size);
  const app = initializeApp({ projectId, apiKey: 'synthetic' }, uid);
  const db = getFirestore(app);
  connectFirestoreEmulator(db, '127.0.0.1', Number(match[1]), { mockUserToken: { sub: uid, email_verified: true } });
  try {
    const expenses = collection(db, 'users', uid, 'expenses');
    const listener = await listenOnce(expenses, size);
    const paged = await pagedRead(expenses);
    assert.deepEqual([paged.rows, paged.total, paged.seenMatch], [size, size, true]);
    console.log(JSON.stringify({ size, listener, paged }));
  } finally {
    await deleteApp(app);
  }
}
