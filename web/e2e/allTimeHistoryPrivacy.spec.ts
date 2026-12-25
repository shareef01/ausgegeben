import { chromium, expect, test, type Page } from '@playwright/test';
import { en } from '../src/i18n/en';
import { FIRESTORE_EMULATOR, createVerifiedUser, resetAuthEmulator, resetFirestoreEmulator, seedScopedTrust, signIn, TRUSTED_DEVICE_KEY } from './helpers';

const DB = 'ausgegeben-all-time-history-v1';
const email = 'history-privacy@example.test';
const password = 'Synthetic-password-42';
let owner: string;

async function openHistory(page: Page, seed = false, expectOfflineCache = false) {
  await page.locator('#app-main').waitFor();
  return page.evaluate(async ({ seed, expectOfflineCache }) => {
    const historyPath = '/src/services/allTimeHistoryStore.ts';
    const firebasePath = '/src/services/firebase.ts';
    const { allTimeHistoryStore } = await import(historyPath);
    const { getFirebaseAuth, getFirebaseFirestore } = await import(firebasePath);
    const auth = getFirebaseAuth();
    await auth.authStateReady();
    const uid = auth.currentUser.uid;
    if (seed) {
      // Use the same optimized SDK module as the app's Firestore singleton.
      const resource = performance.getEntriesByType('resource')
        .map(entry => entry.name).find(url => url.includes('/firebase_firestore.js'));
      if (!resource) throw new Error('Firestore SDK was not loaded');
      const { doc, setDoc } = await import(resource);
      await setDoc(doc(getFirebaseFirestore(), 'users', uid, 'categories', 'privacy-category'), {
        id: 'privacy-category', name: 'Synthetic', iconName: 'restaurant', colorInt: -1,
        transactionType: 'expense', sortOrder: 0, updatedAt: 1700000000000,
      });
      await setDoc(doc(getFirebaseFirestore(), 'users', uid, 'expenses', 'synthetic-row'), {
        id: 'synthetic-row', amount: 12.34, dateMillis: 1700000000000, updatedAt: 1700000000000,
        categoryId: 'privacy-category', transactionType: 'expense', note: 'synthetic',
      });
    }
    return new Promise<string[]>((resolve) => {
      const unsubscribe = allTimeHistoryStore.subscribe(uid, (rows: { id: string }[], error: boolean, incomplete: boolean,
        status: { fromCache: boolean; verified: boolean }) => {
        if (expectOfflineCache && (!rows.length || !status.fromCache || status.verified)) return;
        if (expectOfflineCache || error || !incomplete) {
          queueMicrotask(() => unsubscribe());
          resolve(rows.map(row => row.id));
        }
      });
    });
  }, { seed, expectOfflineCache });
}

async function persistedIds(page: Page): Promise<string[] | null> {
  return page.evaluate(async (name) => {
    if (!(await indexedDB.databases()).some(db => db.name === name)) return null;
    return new Promise<string[] | null>((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onupgradeneeded = () => {
        // Deletion can win the race with databases(). Never create a database to inspect it.
        request.transaction?.abort();
        resolve(null);
      };
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction('expenses');
        const rows = tx.objectStore('expenses').getAll();
        tx.oncomplete = () => {
          db.close();
          resolve(rows.result.map(row => row.expense.id).sort());
        };
        tx.onabort = () => { db.close(); reject(tx.error); };
      };
    });
  }, DB);
}

test.beforeEach(async () => {
  await resetAuthEmulator();
  await resetFirestoreEmulator();
  owner = await createVerifiedUser(email, password);
});

test('fresh untrusted history stays in memory across visits', async ({ page }) => {
  await signIn(page, email, password);
  expect(await openHistory(page, true)).toEqual(['synthetic-row']);
  expect(await persistedIds(page)).toBeNull();
  await page.reload();
  expect(await openHistory(page)).toEqual(['synthetic-row']);
  expect(await persistedIds(page)).toBeNull();
});

test('trusted history survives reload, then legacy data is purged on untrusted startup', async ({ page }) => {
  await seedScopedTrust(page, owner);
  await signIn(page, email, password);
  expect(await openHistory(page, true)).toEqual(['synthetic-row']);
  await expect.poll(() => persistedIds(page)).toEqual(['synthetic-row']);
  await page.reload();
  expect(await openHistory(page)).toEqual(['synthetic-row']);
  await page.evaluate(key => localStorage.removeItem(key), TRUSTED_DEVICE_KEY);
  await page.reload();
  await expect.poll(() => persistedIds(page)).toBeNull();
});

test('revocation and re-consent cannot revive the old grant of a paused peer', async ({ context, page }) => {
  // The peer initializes Firestore before trust. Its in-flight query can finish
  // after revocation because it has no SDK disk cache that needs to be closed.
  const peer = await context.newPage();
  await signIn(peer, email, password);
  await seedScopedTrust(page, owner);
  await signIn(page, email, password);
  await openHistory(page, true);
  await expect.poll(() => persistedIds(page)).toEqual(['synthetic-row']);

  await peer.evaluate(async historyDb => {
    const historyPath = '/src/services/allTimeHistoryStore.ts';
    const firebasePath = '/src/services/firebase.ts';
    const { allTimeHistoryStore } = await import(historyPath);
    const { getFirebaseAuth, getFirebaseFirestore } = await import(firebasePath);
    const uid = getFirebaseAuth().currentUser.uid;
    const sdkUrl = performance.getEntriesByType('resource')
      .map(entry => entry.name).find(url => url.includes('/firebase_firestore.js'))!;
    const { doc, setDoc } = await import(sdkUrl);
    const db = getFirebaseFirestore();
    await setDoc(doc(db, 'users', uid, 'expenses', 'synthetic-new'), {
      amount: 5.67, dateMillis: 1700000000000, updatedAt: 1700000000001,
      categoryId: 'privacy-category', transactionType: 'expense', note: 'synthetic',
    });
    // Turn the saved checkpoint into an interrupted scan without changing
    // its stored row. The next subscription enters the real backfill path.
    await new Promise<void>((resolve, reject) => {
      const open = indexedDB.open(historyDb);
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction('meta', 'readwrite');
        const meta = tx.objectStore('meta');
        const read = meta.get(uid);
        read.onsuccess = () => meta.put({ ...read.result, backfillComplete: false });
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onabort = () => { db.close(); reject(tx.error); };
      };
    });
    let resume!: () => void;
    let entered!: () => void;
    const paused = new Promise<void>(resolve => { entered = resolve; });
    const refreshed = new Promise<string[]>(resolve => {
      allTimeHistoryStore.subscribe(uid, (rows: { id: string }[], error: boolean, incomplete: boolean) => {
        if (error || (!incomplete && rows.some(row => row.id === 'synthetic-new') && resume)) {
          resolve(rows.map(row => row.id).sort());
        }
      }, {
        beforeBackfillPage: () => new Promise<void>(release => {
          resume = release;
          entered();
        }),
      });
    });
    Object.assign(window, { historyPrivacyHarness: { resume: () => resume(), refreshed } });
    await paused;
  }, DB);
  const result = await page.evaluate(async () => {
    const firebasePath = '/src/services/firebase.ts';
    const { setPersistentStorageEnabled } = await import(firebasePath);
    let cleanupError;
    try {
      await setPersistentStorageEnabled(false);
    } catch (error) {
      cleanupError = (error as Error).message;
    }
    return { consent: localStorage.getItem('ausgegeben-trusted-device-persistence'), cleanupError };
  });
  expect(result).toEqual({ consent: null, cleanupError: 'firestore_storage_retained' });
  expect(await persistedIds(page)).toBeNull();
  await page.evaluate(async () => {
    const firebasePath = '/src/services/firebase.ts';
    const { setPersistentStorageEnabled } = await import(firebasePath);
    await setPersistentStorageEnabled(true);
  });
  await expect.poll(() => page.evaluate(key => JSON.parse(localStorage.getItem(key) ?? 'null')?.owner, TRUSTED_DEVICE_KEY)).toBe(owner);
  const freshRows = await peer.evaluate(async () => {
    const { resume, refreshed } = (window as unknown as {
      historyPrivacyHarness: { resume: () => void; refreshed: Promise<string[]> };
    }).historyPrivacyHarness;
    resume();
    return refreshed;
  });
  expect(freshRows).toEqual(['synthetic-new', 'synthetic-row']);
  expect(await persistedIds(peer)).toBeNull();
});

test('blocked legacy history is skipped and cleanup becomes visible until it can finish', async ({ context, page }) => {
  await signIn(page, email, password);
  await openHistory(page, true);
  const peer = await context.newPage();
  // Use a same-origin static resource so the older connection does not run cleanup.
  await peer.goto('/manifest.webmanifest');
  await peer.evaluate(async name => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('meta', { keyPath: 'uid' });
        request.result.createObjectStore('expenses', { keyPath: 'key' }).createIndex('byUid', 'uid');
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    Object.assign(window, { historyDbBlocker: db });
  }, DB);
  const firebasePath = '/src/services/firebase.ts';
  const uid = await page.evaluate(async path => (await import(path)).getFirebaseAuth().currentUser.uid, firebasePath);
  await peer.evaluate(async uid => {
    const db = (window as unknown as { historyDbBlocker: IDBDatabase }).historyDbBlocker;
    const tx = db.transaction(['meta', 'expenses'], 'readwrite');
    tx.objectStore('meta').put({
      uid, backfillComplete: true, watermarkUpdatedAt: 1700000000000,
      backfillAfterId: null, recoveryGeneration: '',
    });
    tx.objectStore('expenses').put({
      key: uid + ':legacy-only', uid,
      expense: { id: 'legacy-only', dateMillis: 1700000000000, amount: 8.90 },
    });
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  }, uid);
  await page.reload();
  await expect(page.getByRole('alert').filter({ hasText: en.settingsHistoryCleanupFailed })).toBeVisible();
  expect(await openHistory(page)).toEqual(['synthetic-row']);
  await peer.close();
  await expect.poll(() => persistedIds(page)).toBeNull();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByText(en.settingsHistoryCleanupFailed)).toHaveCount(0);
});

test('trusted history loads after a browser process restart with Firestore unreachable', async ({ baseURL }, testInfo) => {
  const profile = testInfo.outputPath('profile');
  const launch = () => chromium.launchPersistentContext(profile, {
    baseURL, ...(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {}),
  });
  const original = await launch();
  try {
    const page = await original.newPage();
    await seedScopedTrust(page, owner);
    await signIn(page, email, password, true);
    expect(await openHistory(page, true)).toEqual(['synthetic-row']);
    await expect.poll(() => persistedIds(page)).toEqual(['synthetic-row']);
  } finally {
    await original.close();
  }
  const restarted = await launch();
  try {
    await restarted.route(`${FIRESTORE_EMULATOR}/**`, route => route.abort());
    const page = await restarted.newPage();
    await page.goto('/');
    expect(await openHistory(page, false, true)).toEqual(['synthetic-row']);
    await page.evaluate(async () => {
      const historyPath = '/src/services/allTimeHistoryStore.ts';
      const firebasePath = '/src/services/firebase.ts';
      const { getFirebaseAuth } = await import(firebasePath);
      const { allTimeHistoryStore } = await import(historyPath);
      const uid = getFirebaseAuth().currentUser.uid;
      // Bind demand while refreshing. Both the rows and their durable
      // checkpoint must remain available when the server is unreachable.
      const unsubscribe = allTimeHistoryStore.subscribe(uid, () => {});
      allTimeHistoryStore.refresh(uid);
      unsubscribe();
    });
    expect(await persistedIds(page)).toEqual(['synthetic-row']);
    expect(await openHistory(page, false, true)).toEqual(['synthetic-row']);
  } finally {
    await restarted.close();
  }
});

test('revocation preserves pending Firestore writes and the submission journal in a peer tab', async ({ context, page }) => {
  await signIn(page, email, password);
  await openHistory(page, true);
  const peer = await context.newPage();
  await seedScopedTrust(peer, owner);
  await signIn(peer, email, password);
  await openHistory(peer);
  await expect.poll(() => persistedIds(peer)).toEqual(['synthetic-row']);
  await peer.evaluate(async () => {
    const firebasePath = '/src/services/firebase.ts';
    const journalPath = '/src/services/expenseSubmissionJournal.ts';
    const { getFirebaseAuth, getFirebaseFirestore } = await import(firebasePath);
    const { beginExpenseSubmission } = await import(journalPath);
    const uid = getFirebaseAuth().currentUser.uid;
    const db = getFirebaseFirestore();
    const sdkUrl = performance.getEntriesByType('resource')
      .map(entry => entry.name).find(url => url.includes('/firebase_firestore.js'))!;
    const { disableNetwork, doc, enableNetwork, getDocFromCache, getDocFromServer, onSnapshot, setDoc } = await import(sdkUrl);
    const expense = doc(db, 'users', uid, 'expenses', 'offline-row');
    await beginExpenseSubmission(uid);
    await disableNetwork(db);
    const pending = new Promise<void>(resolve => {
      const unsubscribe = onSnapshot(expense, { includeMetadataChanges: true }, (snap: { metadata: { hasPendingWrites: boolean } }) => {
        if (snap.metadata.hasPendingWrites) {
          unsubscribe();
          resolve();
        }
      });
    });
    const ack = setDoc(expense, {
      amount: 5.67, dateMillis: 1700000000000, updatedAt: 1700000000001,
      categoryId: 'privacy-category', transactionType: 'expense', note: 'synthetic',
    });
    Object.assign(window, {
      offlineHistoryHarness: {
        pending: async () => (await getDocFromCache(expense)).metadata.hasPendingWrites,
        reconnect: async () => {
          await enableNetwork(db);
          await ack;
          return true;
        },
      },
    });
    await pending;
  });

  await page.getByRole('button', { name: en.navSettings }).click();
  await page.getByRole('checkbox', { name: en.settingsTrustedDevice }).click();
  await expect(page.getByText(en.settingsFirestoreStorageRetained)).toBeVisible({ timeout: 15_000 });
  await expect(peer.getByText(en.settingsStorageRevocationPending)).toBeVisible();
  expect(await persistedIds(page)).toBeNull();
  // A submitted write can settle while a draft or restore still needs the tab.
  await peer.evaluate(async () => {
    const path = '/src/services/staleBuild.ts';
    const { beginCriticalOperation } = await import(path);
    Object.assign(window, { releaseTestCriticalOperation: beginCriticalOperation() });
  });
  const peerReload = peer.waitForEvent('framenavigated', frame => frame === peer.mainFrame());
  const result = await peer.evaluate(async () => {
    const { pending, reconnect } = (window as unknown as {
      offlineHistoryHarness: { pending: () => Promise<boolean>; reconnect: () => Promise<number> };
    }).offlineHistoryHarness;
    const queued = await pending();
    const journalName = 'ausgegeben-operations';
    const journalRows = await new Promise<number>((resolve, reject) => {
      const request = indexedDB.open(journalName);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const store = db.objectStoreNames.item(0)!;
        const tx = db.transaction(store);
        const count = tx.objectStore(store).count();
        tx.oncomplete = () => { db.close(); resolve(count.result); };
        tx.onabort = () => { db.close(); reject(tx.error); };
      };
    });
    await reconnect();
    return { queued, journalRows };
  });
  expect(result).toEqual({ queued: true, journalRows: 1 });
  await expect(peer.getByText(en.settingsStorageRevocationPending)).toBeVisible();
  await peer.evaluate(() => (Reflect.get(window, 'releaseTestCriticalOperation') as () => void)());
  await peerReload;
  await peer.locator('#app-main').waitFor();
  expect(await peer.evaluate(async () => {
    const path = '/src/services/firebase.ts';
    return (await import(path)).isFirestoreCachePersistent();
  })).toBe(false);
  expect(await openHistory(peer)).toContain('offline-row');
});

test('Insights reconciles detached history from 1,234¢ to 1,801¢ and refreshes the shared ledger', async ({ context, page }) => {
  await signIn(page, email, password);
  expect(await openHistory(page, true)).toEqual(['synthetic-row']);
  const peer = await context.newPage();
  await signIn(peer, email, password);
  const authoritative = await peer.evaluate(async () => {
    const firebasePath = '/src/services/firebase.ts';
    const { getFirebaseAuth, getFirebaseFirestore } = await import(firebasePath);
    const uid = getFirebaseAuth().currentUser.uid;
    const db = getFirebaseFirestore();
    const sdkUrl = performance.getEntriesByType('resource')
      .map(entry => entry.name).find(url => url.includes('/firebase_firestore.js'))!;
    const { collection, doc, getDocsFromServer, setDoc } = await import(sdkUrl);
    const expenses = collection(db, 'users', uid, 'expenses');
    await setDoc(doc(expenses, 'other-row'), {
      amount: 5.67, dateMillis: 1700000000000, updatedAt: 1699999999000,
      categoryId: 'privacy-category', transactionType: 'expense', note: 'synthetic',
    });
    const snapshot = await getDocsFromServer(expenses);
    return {
      ids: snapshot.docs.map((d: { id: string }) => d.id).sort(),
      cents: snapshot.docs.reduce((sum: number, d: { data: () => { amount: number } }) =>
        sum + Math.round(d.data().amount * 100), 0),
    };
  });
  expect(authoritative).toEqual({ ids: ['other-row', 'synthetic-row'], cents: 1801 });
  await page.getByRole('button', { name: en.navInsights }).click();
  await page.locator('.insights-period-card').getByRole('button').click();
  await page.getByRole('dialog').getByRole('button', { name: en.periodAllTime, exact: true }).click();
  const total = page.locator('.insights-summary-dock__row--expense .insights-summary-dock__value');
  await expect(total).toContainText('18.01');
  const refresh = page.getByRole('button', { name: en.historyRefresh });
  await expect(refresh).toBeVisible();
  await refresh.click();
  await expect(total).toContainText('18.01');
  await expect(page.getByText(en.historyUnverified)).toHaveCount(0);
  await expect(page.getByText(en.historySyncing)).toHaveCount(0);
});

test('revocation recovers when a trusted IndexedDB transaction was already committing', async ({ context, page }) => {
  await seedScopedTrust(page, owner);
  await signIn(page, email, password);
  const peer = await context.newPage();
  await peer.goto('/');
  // Remove consent synchronously inside the first history write transaction.
  // The already-open transaction may finish before the peer can erase it.
  await page.evaluate(key => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value: unknown, recordKey?: IDBValidKey) {
      const result = put.call(this, value, recordKey);
      if (this.transaction.db.name === 'ausgegeben-all-time-history-v1' && this.name === 'expenses') {
        IDBObjectStore.prototype.put = put;
        localStorage.removeItem(key);
      }
      return result;
    };
  }, TRUSTED_DEVICE_KEY);
  expect(await openHistory(page, true)).toEqual(['synthetic-row']);
  await expect.poll(() => page.evaluate(key => localStorage.getItem(key), TRUSTED_DEVICE_KEY)).toBeNull();
  // Poll the database catalog. Opening the database while deletion is queued
  // would itself wait behind the delete request.
  await expect.poll(() => peer.evaluate(async name => (await indexedDB.databases()).some(db => db.name === name), DB)).toBe(false);
});

test('another account can sign out without erasing a dormant edit submitted after an SDK flush began', async ({ baseURL }, testInfo) => {
  const other = 'dormant-other@example.test';
  await createVerifiedUser(other, password);
  const profile = testInfo.outputPath('dormant-profile');
  const launch = () => chromium.launchPersistentContext(profile, {
    baseURL, ...(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {}),
  });
  const first = await launch();
  try {
    const page = await first.newPage();
    await seedScopedTrust(page, owner);
    await signIn(page, email, password);
    expect(await openHistory(page, true)).toEqual(['synthetic-row']);
    const pending = await page.evaluate(async () => {
      const firebasePath = '/src/services/firebase.ts';
      const journalPath = '/src/services/expenseSubmissionJournal.ts';
      const { getFirebaseAuth, getFirebaseFirestore } = await import(firebasePath);
      const { beginExpenseSubmission } = await import(journalPath);
      const db = getFirebaseFirestore();
      const uid = getFirebaseAuth().currentUser.uid;
      const sdkUrl = performance.getEntriesByType('resource').map(e => e.name).find(e => e.includes('/firebase_firestore.js'))!;
      const { disableNetwork, doc, onSnapshot, updateDoc, waitForPendingWrites } = await import(sdkUrl);
      const ref = doc(db, 'users', uid, 'expenses', 'synthetic-row');
      await beginExpenseSubmission(uid);
      await disableNetwork(db);
      const earlierFlush = waitForPendingWrites(db);
      const locallyQueued = new Promise<boolean>(resolve => {
        const stop = onSnapshot(ref, { includeMetadataChanges: true }, (snap: { metadata: { hasPendingWrites: boolean } }) => {
          if (snap.metadata.hasPendingWrites) { stop(); resolve(true); }
        });
      });
      void updateDoc(ref, { amount: 45.67 });
      await earlierFlush;
      return locallyQueued;
    });
    expect(pending).toBe(true);
    await page.getByRole('button', { name: en.navSettings }).click();
    const trusted = page.getByRole('checkbox', { name: en.settingsTrustedDevice });
    await expect(trusted).toBeChecked();
    await trusted.click();
    await expect(page.getByText(en.settingsStorageRevocationPending)).toBeVisible();
    await expect.poll(() => page.evaluate(key => localStorage.getItem(key), TRUSTED_DEVICE_KEY)).toBeNull();
  } finally {
    await first.close();
  }
  const restarted = await launch();
  try {
    const page = await restarted.newPage();
    await signIn(page, other, password);
    expect(await openHistory(page)).toEqual([]);
    expect(await page.evaluate(async () => {
      const firebasePath = '/src/services/firebase.ts';
      return (await import(firebasePath)).isFirestoreCachePersistent();
    })).toBe(false);
    await page.getByRole('button', { name: en.navSettings }).click();
    await page.getByRole('button', { name: en.settingsSignOut, exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: en.settingsSignOut }).click();
    await expect(page.getByText(en.settingsFirestoreStorageRetained)).toBeVisible();
    await page.getByText(en.settingsFirestoreStorageRetained).click();
    await expect(page.getByText(en.settingsFirestoreStorageRecovery)).toBeVisible();
    await expect(page.getByText(en.settingsFirestoreStorageLeaveOff)).toBeVisible();

    await signIn(page, email, password);
    await page.getByRole('button', { name: en.navSettings }).click();
    const trusted = page.getByRole('checkbox', { name: en.settingsTrustedDevice });
    await expect(trusted).not.toBeChecked();
    const reloaded = page.waitForEvent('framenavigated', frame => frame === page.mainFrame());
    await trusted.click();
    await reloaded;
    await page.locator('#app-main').waitFor();
    const result = await page.evaluate(async () => {
      const firebasePath = '/src/services/firebase.ts';
      const { getFirebaseAuth, getFirebaseFirestore } = await import(firebasePath);
      const db = getFirebaseFirestore();
      const uid = getFirebaseAuth().currentUser.uid;
      const sdkUrl = performance.getEntriesByType('resource').map(e => e.name).find(e => e.includes('/firebase_firestore.js'))!;
      const { doc, getDocFromServer, waitForPendingWrites } = await import(sdkUrl);
      await waitForPendingWrites(db);
      const snapshot = await getDocFromServer(doc(db, 'users', uid, 'expenses', 'synthetic-row'));
      return Math.round(snapshot.data().amount * 100);
    });
    expect(result).toBe(4567);
  } finally {
    await restarted.close();
  }
});
