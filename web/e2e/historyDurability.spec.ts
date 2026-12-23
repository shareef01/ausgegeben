import { chromium, expect, test, type Page } from '@playwright/test';
import { en } from '../src/i18n/en';
import { createVerifiedUser, FIRESTORE_EMULATOR, PROJECT_ID, reloadPage, resetAuthEmulator, resetFirestoreEmulator, seedScopedTrust, signIn, TRUSTED_DEVICE_KEY } from './helpers';

const email = 'history-durability@example.test';
const password = 'Synthetic-profile-42';
const dbName = 'ausgegeben-all-time-history-v1';
const revision = 1700000000000;
const rowId = (index: number) => `row-${String(index).padStart(3, '0')}`;

let owner: string;
test.beforeEach(async () => {
  await resetAuthEmulator();
  await resetFirestoreEmulator();
  owner = await createVerifiedUser(email, password);
});

async function commit(upserts: Array<{ id: string; deleted?: boolean; updatedAt?: number | null }>, deletes: string[] = []) {
  const prefix = `projects/${PROJECT_ID}/databases/(default)/documents/users/${owner}/expenses/`;
  const writes = [
    ...upserts.map(({ id, deleted, updatedAt }) => ({ update: { name: prefix + id, fields: {
      amount: { doubleValue: 1.01 }, dateMillis: { integerValue: String(revision) },
      ...(updatedAt === null ? {} : { updatedAt: { integerValue: String(updatedAt ?? revision) } }), note: { stringValue: 'Synthetic' },
      categoryId: { stringValue: '0' }, transactionType: { stringValue: 'expense' },
      deleted: { booleanValue: deleted ?? false },
    } } })),
    ...deletes.map(id => ({ delete: prefix + id })),
  ];
  // The emulator can abort an admin write while a client transaction holds
  // the lock. Fixture writes are idempotent, so safely retry that response.
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await fetch(`${FIRESTORE_EMULATOR}/v1/projects/${PROJECT_ID}/databases/(default)/documents:commit`, {
      method: 'POST', headers: { authorization: 'Bearer owner', 'content-type': 'application/json' },
      body: JSON.stringify({ writes }),
    });
    if (response.ok) return;
    if (response.status !== 409 || attempt === 2) throw new Error(await response.text());
  }
}

async function observe(page: Page) {
  await page.locator('#app-main').waitFor();
  await page.evaluate(async () => {
    const historyPath = '/src/services/allTimeHistoryStore.ts';
    const firebasePath = '/src/services/firebase.ts';
    const { getFirebaseAuth } = await import(firebasePath);
    const { allTimeHistoryStore } = await import(historyPath);
    allTimeHistoryStore.subscribe(getFirebaseAuth().currentUser.uid, (rows: { id: string }[], _error: boolean,
      _incomplete: boolean, status: { coverageComplete: boolean; verified: boolean; fromCache: boolean }) => {
      Object.assign(window, { testHistory: { ids: rows.map(row => row.id).sort(), ...status } });
    });
  });
}

const live = (page: Page) => page.evaluate(() => Reflect.get(window, 'testHistory'));

async function seedUncategorized() {
  const response = await fetch(`${FIRESTORE_EMULATOR}/v1/projects/${PROJECT_ID}/databases/(default)/documents/users/${owner}/categories/0`,
    { method: 'PATCH', headers: { authorization: 'Bearer owner', 'content-type': 'application/json' },
      body: JSON.stringify({ fields: {
        name: { stringValue: 'Uncategorized' }, iconName: { stringValue: 'shopping_bag' },
        colorInt: { integerValue: '-16777216' }, sortOrder: { integerValue: '0' },
        transactionType: { stringValue: 'expense' }, updatedAt: { integerValue: String(revision) },
      } }) });
  if (!response.ok) throw new Error(await response.text());
}

async function persisted(page: Page): Promise<string[]> {
  return page.evaluate(async name => {
    if (!(await indexedDB.databases()).some(entry => entry.name === name)) return [];
    return new Promise<string[]>((resolve, reject) => {
      const open = indexedDB.open(name);
      open.onerror = () => reject(open.error);
      open.onupgradeneeded = () => open.transaction?.abort();
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction('expenses');
        const rows = tx.objectStore('expenses').getAll();
        tx.oncomplete = () => { db.close(); resolve(rows.result.map(row => row.expense.id).sort()); };
        tx.onabort = () => { db.close(); reject(tx.error); };
      };
    });
  }, dbName);
}

test('persists proven prefix deletions, keeps evictions, and reopens the checkpoint offline', async ({ baseURL }, testInfo) => {
  test.setTimeout(75_000);
  const profile = testInfo.outputPath('profile');
  const launch = () => chromium.launchPersistentContext(profile, {
    baseURL, ...(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {}),
  });
  const expected = Array.from({ length: 502 }, (_, index) => rowId(index));
  await seedUncategorized();
  await commit(expected.slice(0, 400).map(id => ({ id })));
  await commit(expected.slice(400).map(id => ({ id })));
  let context = await launch();
  try {
    let page = await context.newPage();
    await seedScopedTrust(page, owner);
    await signIn(page, email, password, true);
    await observe(page);
    await expect.poll(() => persisted(page), { timeout: 20_000 }).toEqual(expected);

    // Remove a prefix member as a peer would. The last row enters the bounded watch.
    await commit([], [rowId(5)]);
    expected.splice(expected.indexOf(rowId(5)), 1);
    await expect.poll(async () => (await live(page))?.ids).toEqual(expected);
    await expect.poll(() => persisted(page)).toEqual(expected);

    // An earlier inserted ID pushes a valid later row out of the watch.
    await commit([{ id: 'ahead' }]);
    expected.unshift('ahead');
    await expect.poll(() => persisted(page)).toEqual(expected);

    // A soft deletion and its undo preserve raw membership while changing live rows.
    await commit([{ id: rowId(7), deleted: true, updatedAt: revision + 1 }]);
    await expect.poll(() => persisted(page)).toEqual(expected.filter(id => id !== rowId(7)));
    await commit([{ id: rowId(7), updatedAt: revision + 2 }]);
    await expect.poll(() => persisted(page)).toEqual(expected);

    const rejection = await page.evaluate(async () => {
      const path = '/src/services/firebase.ts';
      const { getFirebaseAuth, getFirebaseFirestore } = await import(path);
      const resource = performance.getEntriesByType('resource').map(e => e.name).find(e => e.includes('/firebase_firestore.js'))!;
      const { deleteDoc, doc } = await import(resource);
      try {
        await deleteDoc(doc(getFirebaseFirestore(), 'users', getFirebaseAuth().currentUser.uid, 'expenses', 'row-009'));
        return 'accepted';
      } catch (error) {
        return (error as { code?: string }).code;
      }
    });
    expect(rejection).toBe('permission-denied');
    await expect.poll(async () => (await live(page))?.ids).toEqual(expected);
    await expect.poll(() => persisted(page)).toEqual(expected);

    await context.close();
    context = await launch();
    page = await context.newPage();
    const pattern = `**://${FIRESTORE_EMULATOR.replace('http://', '')}/**`;
    await page.route(pattern, route => route.abort());
    await page.goto('/');
    await observe(page);
    await expect.poll(() => live(page)).toMatchObject({ ids: expected, fromCache: true, verified: false });
    await page.unroute(pattern);
    await page.reload();
    await observe(page);
    await commit([], ['ahead', rowId(8)]);
    const final = expected.filter(id => id !== 'ahead' && id !== rowId(8));
    await expect.poll(() => live(page), { timeout: 20_000 }).toMatchObject({ ids: final, verified: true });
    await expect.poll(() => persisted(page)).toEqual(final);
    // Abort the next derived IndexedDB transaction after the delete is queued.
    // The durable state remains the preceding complete checkpoint.
    await page.evaluate(name => {
      const original = IDBObjectStore.prototype.delete;
      IDBObjectStore.prototype.delete = function (key) {
        const request = original.call(this, key);
        if (this.transaction.db.name === name && this.name === 'expenses' && String(key).endsWith(':row-010')) {
          IDBObjectStore.prototype.delete = original;
          this.transaction.abort();
          Object.assign(window, { abortedHistoryCheckpoint: true });
        }
        return request;
      };
    }, dbName);
    await commit([], [rowId(10)]);
    const afterAbort = final.filter(id => id !== rowId(10));
    await expect.poll(() => live(page)).toMatchObject({ ids: afterAbort, verified: true });
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'abortedHistoryCheckpoint'))).toBe(true);
    await expect.poll(() => persisted(page)).toEqual(final);
    await page.reload();
    await observe(page);
    await expect.poll(() => live(page)).toMatchObject({ ids: afterAbort, verified: true });
    await expect.poll(() => persisted(page)).toEqual(afterAbort);
  } finally {
    await context.close();
  }
});

test('reconciles an evicted legacy row when the observed range expands', async ({ page }) => {
  const ids = Array.from({ length: 503 }, (_, index) => rowId(index));
  const rows = ids.map(id => ({ id, updatedAt: null }));
  await seedUncategorized();
  await commit(rows.slice(0, 400));
  await commit(rows.slice(400));
  await seedScopedTrust(page, owner);
  await signIn(page, email, password);
  await observe(page);
  await expect.poll(() => persisted(page), { timeout: 20_000 }).toEqual(ids);

  await commit([{ id: '-01', updatedAt: null }, { id: '-02', updatedAt: null }]);
  await expect.poll(() => persisted(page)).toEqual(['-01', '-02', ...ids]);
  await commit([], [rowId(500)]);
  await commit([], ['-01', '-02']);
  const expected = ids.filter(id => id !== rowId(500));
  await expect.poll(async () => Promise.all([(await live(page))?.ids, persisted(page)]))
    .toEqual([expected, expected]);
});

for (const restart of [false, true]) {
  test(`reconciles an unobserved legacy ID when coverage expands (restart: ${restart})`, async ({ page }) => {
    test.setTimeout(60_000);
    const ids = Array.from({ length: 503 }, (_, index) => rowId(index));
    const rows = ids.map(id => ({ id, updatedAt: null }));
    await seedUncategorized();
    await commit(rows.slice(0, 400));
    await commit(rows.slice(400));
    await seedScopedTrust(page, owner);
    await signIn(page, email, password, restart);
    await observe(page);
    await expect.poll(() => persisted(page), { timeout: 20_000 }).toEqual(ids);

    if (restart) {
      await commit([{ id: '-01', updatedAt: null }]);
      await expect.poll(() => persisted(page)).toEqual(['-01', ...ids]);
      await page.reload();
      await observe(page);
      await expect.poll(() => live(page)).toMatchObject({
        ids: ['-01', ...ids], coverageComplete: true, fromCache: false, verified: false,
      });
    }

    const omitted = rowId(restart ? 500 : 501);
    await commit([], [omitted]);
    await commit([], [restart ? '-01' : rowId(0)]);
    const expected = ids.filter(id => id !== omitted && (restart || id !== rowId(0)));
    await expect.poll(async () => Promise.all([(await live(page))?.ids, persisted(page)]))
      .toEqual([expected, expected]);
    expect(await live(page)).toMatchObject({ verified: false, coverageComplete: true });
  });
}

test('ownerless and incomplete grants never authorize another account', async ({ page }) => {
  await page.addInitScript(key => {
    if (sessionStorage.getItem('legacy-seeded')) return;
    localStorage.setItem(key, 'true');
    localStorage.setItem('ausgegeben-history-storage-consent', 'partial-legacy-token');
    sessionStorage.setItem('legacy-seeded', 'true');
  }, TRUSTED_DEVICE_KEY);
  await signIn(page, email, password, true);
  const persistent = () => page.evaluate(async () => {
    const path = '/src/services/firebase.ts';
    return (await import(path)).isFirestoreCachePersistent();
  });
  expect(await persistent()).toBe(false);
  await reloadPage(page);
  await page.locator('#app-main').waitFor();
  expect(await persistent()).toBe(false);

  const other = 'another-durability-owner@example.test';
  const otherUid = await createVerifiedUser(other, password);
  await page.getByRole('button', { name: en.navSettings }).click();
  await page.getByRole('button', { name: en.settingsSignOut, exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: en.settingsSignOut }).click();
  await page.locator('#auth-email').waitFor();
  await page.evaluate(({ key, owner }) => {
    localStorage.setItem('ausgegeben-trusted-device-owner', owner);
    localStorage.removeItem('ausgegeben-history-storage-consent');
    localStorage.setItem(key, 'true');
  }, { key: TRUSTED_DEVICE_KEY, owner });
  await signIn(page, other, password, true);
  expect(await persistent()).toBe(false);
  await reloadPage(page);
  await page.locator('#app-main').waitFor();
  expect(await persistent()).toBe(false);

  await page.getByRole('button', { name: en.navSettings }).click();
  const navigation = page.waitForEvent('framenavigated', frame => frame === page.mainFrame());
  await page.getByRole('checkbox', { name: en.settingsTrustedDevice }).click();
  await navigation;
  await page.locator('#app-main').waitFor();
  expect(await persistent()).toBe(true);
  expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key)!).owner, TRUSTED_DEVICE_KEY)).toBe(otherUid);
});

test('a drained revocation reloads before subsequent writes can become durable', async ({ page }) => {
  await seedScopedTrust(page, owner);
  await signIn(page, email, password, true);
  await commit([{ id: rowId(1) }]);
  await observe(page);
  await expect.poll(() => persisted(page)).toEqual([rowId(1)]);
  await page.getByRole('button', { name: en.navSettings }).click();
  const navigation = page.waitForEvent('framenavigated', frame => frame === page.mainFrame());
  await page.getByRole('checkbox', { name: en.settingsTrustedDevice }).click();
  await navigation;
  await page.locator('#app-main').waitFor();

  // Submit a new expense through the replacement SDK, then reopen the old cache offline.
  const newId = await page.evaluate(async () => {
    const path = '/src/repositories/expenseRepository.ts';
    const { expenseRepository } = await import(path);
    await expenseRepository.ensureSeeded();
    const category = (await expenseRepository.getAllCategoriesFromServer()).find(
      (candidate: { transactionType: string }) => candidate.transactionType === 'expense',
    );
    return expenseRepository.insertExpense({
      amount: 4.56, categoryId: category.id, transactionType: 'expense',
      dateMillis: Date.now(), note: 'New expense after revocation',
    });
  });
  const readSdk = (id: string, fromCache: boolean) => page.evaluate(async ({ id, fromCache }) => {
    const path = '/src/services/firebase.ts';
    const { getFirebaseAuth, getFirebaseFirestore, isFirestoreCachePersistent } = await import(path);
    const resource = performance.getEntriesByType('resource').map(e => e.name).find(e => e.includes('/firebase_firestore.js'))!;
    const { doc, getDocFromServer, getDocFromCache } = await import(resource);
    const ref = doc(getFirebaseFirestore(), 'users', getFirebaseAuth().currentUser.uid, 'expenses', id);
    try {
      const result = await (fromCache ? getDocFromCache(ref) : getDocFromServer(ref));
      return { durable: isFirestoreCachePersistent(), present: result.exists() };
    } catch (error) {
      if ((error as { code?: string }).code !== 'unavailable') throw error;
      return { durable: isFirestoreCachePersistent(), present: false };
    }
  }, { id, fromCache });
  expect(await readSdk(newId, false)).toEqual({ durable: false, present: true });
  await page.evaluate(({ key, owner }) => {
    localStorage.setItem(key, JSON.stringify({ owner, id: 'explicit-synthetic-renewal' }));
  }, { key: TRUSTED_DEVICE_KEY, owner });
  await page.route(`**://${FIRESTORE_EMULATOR.replace('http://', '')}/**`, route => route.abort());
  await page.reload();
  const app = page.locator('#app-main');
  const continueOffline = page.getByRole('button', { name: en.prefsContinueOffline });
  await app.or(continueOffline).waitFor();
  if (await continueOffline.isVisible()) await continueOffline.click();
  await app.waitFor();
  expect(await readSdk(rowId(1), true)).toEqual({ durable: true, present: true });
  expect(await readSdk(newId, true)).toEqual({ durable: true, present: false });
});
