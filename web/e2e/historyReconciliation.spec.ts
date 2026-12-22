import { expect, test, type Page, type Route } from '@playwright/test';
import { en } from '../src/i18n/en';
import { createVerifiedUser, FIRESTORE_EMULATOR, PROJECT_ID, seedScopedTrust, signIn } from './helpers';

type LedgerRow = [id: string, cents: number, categoryId: string, type: string];
test.setTimeout(75_000);

const password = 'Synthetic-full-history-61';
const documents = `projects/${PROJECT_ID}/databases/(default)/documents`;
const rowId = (index: number) => `row-${String(index).padStart(4, '0')}`;
const endpoint = `${FIRESTORE_EMULATOR}/v1/${documents}:commit`;
const pattern = /\/users\/[^/]+:runQuery(?:\?|$)/;
const stringValue = (value: string) => ({ stringValue: value });
const integerValue = (value: number) => ({ integerValue: String(value) });
const amount = (cents: number) => ({ amount: { doubleValue: cents / 100 } });

async function commit(writes: unknown[]) {
  const response = await fetch(endpoint, { method: 'POST', headers: {
    authorization: 'Bearer owner', 'content-type': 'application/json',
  }, body: JSON.stringify({ writes }) });
  expect(response.ok, await response.text()).toBe(true);
}

async function observe(page: Page) {
  await page.evaluate(async () => {
    const path = '/src/services/allTimeHistoryStore.ts';
    const authPath = '/src/services/authStore.ts';
    const prefsPath = '/src/services/preferencesStore.ts';
    const { allTimeHistoryStore } = await import(path);
    const { useAuthStore } = await import(authPath);
    const { usePreferencesStore } = await import(prefsPath);
    allTimeHistoryStore.subscribe(useAuthStore.getState().user.uid, (items: {
      id: string; amount: number; categoryId: string; transactionType: string;
    }[], _error: boolean, _incomplete: boolean, status: unknown) => {
      Object.assign(window, { reconciliationState: {
        status,
        rows: items.map(row => [row.id, Math.round(row.amount * 100), row.categoryId, row.transactionType])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      } });
    });
    usePreferencesStore.getState().setAnalyticsPeriod('all_time');
  });
  await page.getByRole('button', { name: en.navInsights }).click();
}

const live = (page: Page) => page.evaluate(() => Reflect.get(window, 'reconciliationState'));

async function seed(page: Page, remember = false, size = 503, waitForInitial = true) {
  const email = `full-history-${crypto.randomUUID()}@example.test`;
  const uid = await createVerifiedUser(email, password);
  const coll = `${documents}/users/${uid}/expenses/`;
  const expected: LedgerRow[] = Array.from({ length: size }, (_, index) => [
    rowId(index), index === 501 ? 18622 : index + 10, '0', index % 3 === 0 ? 'income' : 'expense',
  ]);
  const writes = expected.map(([id, cents, categoryId, type], index) => ({
    update: { name: coll + id, fields: {
      ...amount(cents), categoryId: stringValue(categoryId), transactionType: stringValue(type),
      note: stringValue('Synthetic full check'), dateMillis: integerValue(1700000000000 + index),
      updatedAt: integerValue(1700000000000 - index),
    } },
  }));
  await commit([{ update: { name: `${documents}/users/${uid}/categories/0`, fields: {
    name: stringValue('Synthetic expenses'), iconName: stringValue('home'), colorInt: integerValue(-1),
    sortOrder: integerValue(0), transactionType: stringValue('expense'),
  } } }]);
  for (let offset = 0; offset < writes.length; offset += 400) await commit(writes.slice(offset, offset + 400));
  if (remember) await seedScopedTrust(page, uid);
  await signIn(page, email, password, remember);
  await observe(page);
  if (waitForInitial) await expect.poll(() => live(page), { timeout: 25_000 }).toMatchObject({
    rows: expected, status: { coverageComplete: true, verified: false, reconciliation: { canStart: true } },
  });
  return { uid, email, expected, coll };
}

async function begin(page: Page) {
  await page.getByRole('button', { name: en.historyCheckAction, exact: true }).click();
  const question = page.getByRole('alertdialog');
  await expect(question).toContainText('30,001');
  await question.getByRole('button', { name: en.historyCheckAction, exact: true }).click();
}

function fullCheck(route: Route): boolean {
  const payload = route.request().postDataJSON() as { structuredQuery?: { limit?: number } } | undefined;
  return Number(payload?.structuredQuery?.limit) === 30_001;
}

function holdFullCheck(page: Page) {
  let entered!: () => void;
  let resume!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { resume = resolve; });
  let calls = 0;
  const intercept = async (route: Route) => {
    if (fullCheck(route)) {
      calls++;
      entered();
      await held;
    }
    await route.continue().catch(error => {
      if (!page.isClosed() && !route.request().failure()) throw error;
    });
  };
  return {
    add: () => page.route(pattern, intercept), ready, resume, calls: () => calls,
    stop: () => page.unroute(pattern, intercept),
  };
}

test('replaces a stale legacy amount and hard-deleted row with a complete server snapshot', async ({ page }) => {
  const { expected, coll } = await seed(page);
  const edited = rowId(501);
  const removed = rowId(502);
  await commit([
    { update: { name: coll + edited, fields: amount(1111) }, updateMask: { fieldPaths: ['amount'] } },
    { delete: coll + removed },
    { update: { name: coll + rowId(0), fields: {
      ...amount(2222), updatedAt: integerValue(1700000000001),
    } }, updateMask: { fieldPaths: ['amount', 'updatedAt'] } },
  ]);
  expected[0][1] = 2222;
  await expect.poll(() => live(page)).toMatchObject({ rows: expected });
  await expect(page.getByText(en.historyUnverified, { exact: true })).toBeVisible();

  await begin(page);
  expected[501][1] = 1111;
  expected.pop();
  await expect.poll(() => live(page), { timeout: 20_000 }).toMatchObject({
    rows: expected, status: { coverageComplete: true, verified: false, reconciliation: { phase: 'checked' } },
  });
  await expect(page.getByText(en.historyCheckComplete, { exact: true })).toBeVisible();
  expect(await live(page)).toMatchObject({ rows: expected });
});

test('refuses to publish over live changes and applies a fresh check on retry', async ({ page }) => {
  const { expected, coll } = await seed(page);
  const check = holdFullCheck(page);
  await check.add();
  await begin(page);
  await check.ready;
  await commit([
    { update: { name: coll + rowId(0), fields: {
      ...amount(3333), updatedAt: integerValue(1700000000002),
    } }, updateMask: { fieldPaths: ['amount', 'updatedAt'] } },
    { delete: coll + rowId(50) },
  ]);
  expected[0][1] = 3333;
  expected.splice(50, 1);
  await expect.poll(() => live(page)).toMatchObject({ rows: expected });
  check.resume();
  await expect(page.getByText(en.historyCheckChanged, { exact: true })).toBeVisible();
  await check.stop();
  await begin(page);
  await expect(page.getByText(en.historyCheckComplete, { exact: true })).toBeVisible();
  expect(await live(page)).toMatchObject({ rows: expected, status: { verified: false } });
});

test('cancellation and a competing tab keep the preview and do not issue a second full query', async ({ page, context }) => {
  const { expected, email } = await seed(page);
  const other = await context.newPage();
  await signIn(other, email, password);
  await observe(other);
  await expect.poll(() => live(other), { timeout: 25_000 }).toMatchObject({
    rows: expected, status: { reconciliation: { canStart: true } },
  });
  const check = holdFullCheck(page);
  await check.add();
  await begin(page);
  await check.ready;
  let otherQueries = 0;
  await other.route(pattern, route => {
    if (fullCheck(route)) otherQueries++;
    return route.continue();
  });
  await begin(other);
  await expect(other.getByText(en.historyCheckBusy, { exact: true })).toBeVisible();
  expect(otherQueries).toBe(0);
  await page.getByRole('button', { name: en.actionCancel, exact: true }).click();
  await expect(page.getByText(en.historyCheckCancelled, { exact: true })).toBeVisible();
  expect(check.calls()).toBe(1);
  check.resume();
  await expect.poll(() => live(page)).toMatchObject({
    rows: expected, status: { reconciliation: { running: false, phase: 'cancelled' } },
  });
});

for (const failure of [
  { status: 429, code: 'RESOURCE_EXHAUSTED', notice: en.historyCheckQuota },
  { status: 403, code: 'PERMISSION_DENIED', notice: en.historyCheckDenied },
]) {
  test(`keeps the existing ledger when the full query returns ${failure.status}`, async ({ page }) => {
    const { expected } = await seed(page);
    await page.route(pattern, route => fullCheck(route) ? route.fulfill({
      status: failure.status, json: { error: { status: failure.code, message: 'Synthetic rejection' } },
    }) : route.continue());
    await begin(page);
    await expect(page.getByText(failure.notice, { exact: true })).toBeVisible();
    expect(await live(page)).toMatchObject({ rows: expected, status: { verified: false } });
    await page.unroute(pattern);
    await begin(page);
    await expect(page.getByText(en.historyCheckComplete, { exact: true })).toBeVisible();
  });
}

test('finds a legacy insertion that landed behind the traversed ID cursor', async ({ page }) => {
  let afterPage!: () => void;
  let continueScan!: () => void;
  const cursorSeen = new Promise<void>(resolve => { afterPage = resolve; });
  const held = new Promise<void>(resolve => { continueScan = resolve; });
  await page.route(pattern, async route => {
    const body = route.request().postDataJSON() as {
      structuredQuery?: { limit?: number; startAt?: { values?: { referenceValue?: string }[] } };
    } | null;
    const cursor = body?.structuredQuery?.startAt?.values?.[0]?.referenceValue;
    if (cursor?.endsWith('/row-1000')) {
      afterPage();
      await held;
    }
    await route.continue();
  });
  const { expected, coll } = await seed(page, false, 1100, false);
  await cursorSeen;
  const inserted = 'row-0750-delayed';
  await commit([{ update: { name: coll + inserted, fields: {
    ...amount(1234), categoryId: stringValue('0'), transactionType: stringValue('expense'),
    note: stringValue('Synthetic late writer'), dateMillis: integerValue(1700000000010),
    updatedAt: integerValue(1700000000000 - 1200),
  } } }]);
  continueScan();
  await expect.poll(() => live(page), { timeout: 25_000 }).toMatchObject({
    rows: expected, status: { coverageComplete: true, verified: false, reconciliation: { canStart: true } },
  });
  await begin(page);
  expected.splice(751, 0, [inserted, 1234, '0', 'expense']);
  await expect.poll(() => live(page), { timeout: 20_000 }).toMatchObject({
    rows: expected, status: { verified: false, reconciliation: { phase: 'checked' } },
  });
});

test('abandons a full check across reload and uses the preceding trusted checkpoint', async ({ page }) => {
  const { expected, coll } = await seed(page, true);
  await expect.poll(() => page.evaluate(async () => (await indexedDB.databases()).some(
    db => db.name === 'ausgegeben-all-time-history-v1',
  ))).toBe(true);
  await commit([{ update: { name: coll + rowId(501), fields: amount(1111) }, updateMask: { fieldPaths: ['amount'] } }]);
  const check = holdFullCheck(page);
  await check.add();
  await begin(page);
  await check.ready;
  await page.reload();
  check.resume();
  await check.stop();
  await page.locator('#app-main').waitFor();
  await observe(page);
  await expect.poll(() => live(page), { timeout: 25_000 }).toMatchObject({
    rows: expected, status: { coverageComplete: true, verified: false, reconciliation: { phase: null, canStart: true } },
  });
  await begin(page);
  expected[501][1] = 1111;
  await expect.poll(() => live(page)).toMatchObject({
    rows: expected, status: { verified: false, reconciliation: { phase: 'checked' } },
  });
});

test('a late response from a signed-out account cannot publish into its replacement', async ({ page }) => {
  await seed(page);
  const check = holdFullCheck(page);
  await check.add();
  await begin(page);
  await check.ready;
  await page.getByRole('button', { name: en.navSettings }).click();
  await page.getByRole('button', { name: en.settingsSignOut, exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: en.settingsSignOut }).click();
  await page.locator('#auth-email').waitFor();
  const next = `full-history-replacement-${crypto.randomUUID()}@example.test`;
  await createVerifiedUser(next, password);
  await signIn(page, next, password);
  await observe(page);
  check.resume();
  await check.stop();
  await expect.poll(() => live(page)).toMatchObject({ rows: [], status: { verified: true } });
  await expect(page.getByText(en.historyCheckComplete, { exact: true })).toHaveCount(0);
});

test('includes an acknowledged low-revision edit queued offline by another client', async ({ page, context }) => {
  const { expected, email, uid } = await seed(page);
  const peer = await context.newPage();
  await signIn(peer, email, password);
  await peer.waitForFunction(async () => {
    const path = '/src/services/firebase.ts';
    return (await import(path)).getFirebaseFirestore() !== null;
  });
  const target = rowId(502);
  await peer.evaluate(async ({ uid, target }) => {
    const path = '/src/services/firebase.ts';
    const db = (await import(path)).getFirebaseFirestore();
    const sdkUrl = performance.getEntriesByType('resource').map(e => e.name)
      .find(url => url.includes('/firebase_firestore.js'))!;
    const { disableNetwork, doc, enableNetwork, updateDoc } = await import(sdkUrl);
    await disableNetwork(db);
    const saved = updateDoc(doc(db, 'users', uid, 'expenses', target), {
      amount: 27.01,
      updatedAt: 1700000000000 - 499,
    });
    Object.assign(window, { acknowledgeLegacyEdit: async () => { await enableNetwork(db); await saved; } });
  }, { uid, target });
  const check = holdFullCheck(page);
  await check.add();
  await begin(page);
  await check.ready;
  await peer.evaluate(() => Reflect.get(window, 'acknowledgeLegacyEdit')());
  await expect.poll(() => live(page)).toMatchObject({ rows: expected });
  check.resume();
  expected[502][1] = 2701;
  await expect.poll(() => live(page)).toMatchObject({
    rows: expected, status: { verified: false, reconciliation: { phase: 'checked' } },
  });
});

test('revoking Trusted Device while a read is held discards the replacement', async ({ page }) => {
  const { expected, coll } = await seed(page, true);
  await commit([{ update: { name: coll + rowId(501), fields: amount(1111) }, updateMask: { fieldPaths: ['amount'] } }]);
  const check = holdFullCheck(page);
  await check.add();
  await begin(page);
  await check.ready;
  await page.evaluate(async () => {
    const path = '/src/services/allTimeHistoryStore.ts';
    const firebasePath = '/src/services/firebase.ts';
    const { PERSISTENT_STORAGE_KEY, getHistoryStorageConsent } = await import(firebasePath);
    // Revoke the grant before the SDK response is released. The separate privacy suite
    // exercises the Settings action, inter-tab storage event and SDK restart.
    localStorage.removeItem(PERSISTENT_STORAGE_KEY);
    if (getHistoryStorageConsent() !== null) throw new Error('test grant still active');
    await (await import(path)).purgeUntrustedAllTimeHistory();
  });
  check.resume();
  await expect.poll(() => live(page)).toMatchObject({
    rows: expected, status: { verified: false, reconciliation: { phase: 'changed' } },
  });
  await expect.poll(() => page.evaluate(async () => (await indexedDB.databases()).some(
    db => db.name === 'ausgegeben-all-time-history-v1',
  ))).toBe(false);
});

test('a change to the restore generation invalidates a held snapshot', async ({ page }) => {
  const { expected, uid } = await seed(page);
  const check = holdFullCheck(page);
  await check.add();
  await begin(page);
  await check.ready;
  await commit([{ update: { name: `${documents}/users/${uid}/meta/restoreOperation`, fields: {
    operationId: stringValue('synthetic-replacement'), phase: stringValue('PREPARING'),
  } } }]);
  check.resume();
  await expect.poll(() => live(page)).toMatchObject({
    rows: expected, status: { verified: false, reconciliation: { phase: 'changed' } },
  });
});

test('server-only traversal resumes its last completed page on browser reconnect', async ({ page, context }) => {
  const cursors: string[] = [];
  let interrupted = false;
  await page.route(pattern, async route => {
    const body = route.request().postDataJSON() as {
      structuredQuery?: { startAt?: { values?: { referenceValue?: string }[] } };
    } | null;
    const cursor = body?.structuredQuery?.startAt?.values?.[0]?.referenceValue?.split('/').at(-1);
    if (cursor) cursors.push(cursor);
    if (!interrupted && cursor === rowId(1000)) {
      interrupted = true;
      await context.setOffline(true);
      await route.abort('internetdisconnected');
    } else {
      await route.continue();
    }
  });
  const { expected } = await seed(page, false, 1100, false);
  await expect.poll(() => live(page), { timeout: 20_000 }).toMatchObject({
    status: { error: true, coverageComplete: false, verified: false },
  });
  await context.setOffline(false);
  await expect.poll(() => live(page), { timeout: 20_000 }).toMatchObject({
    rows: expected, status: { coverageComplete: true, verified: false },
  });
  expect(cursors[0]).toBe(rowId(500));
  expect(cursors.slice(1).length).toBeGreaterThanOrEqual(2);
  // Chromium can retry the failed transport before its connectivity event settles.
  // No attempt may replay the already completed page.
  expect(cursors.slice(1).every(cursor => cursor === rowId(1000))).toBe(true);
});

test('Record keeps an empty filtered large preview provisional after traversal', async ({ page }) => {
  await seed(page);
  await page.getByRole('button', { name: en.navRecord }).click();
  await page.locator('.record-filters .period-select__trigger').click();
  await page.getByRole('option', { name: en.recordPeriodAllTime, exact: true }).click();
  await expect(page.locator('.tab-panel--active').getByText(en.historyUnverified, { exact: true })).toBeVisible();
  await page.getByRole('searchbox').fill('Absent from the provisional preview');
  await expect(page.locator('.action-row__content')).toHaveCount(0);
  await expect(page.getByText(en.recordNoMatchesTitle, { exact: true })).toHaveCount(0);
});
