import { chromium, expect, test, type BrowserContext, type Page } from '@playwright/test';
import { en } from '../src/i18n/en';
import { createVerifiedUser, FIRESTORE_EMULATOR, PROJECT_ID, seedScopedTrust, signIn } from './helpers';

/**
 * SYNC-001: a transaction saved, edited or deleted offline, then refused by the server, must
 * stay visible and recoverable. Only a real browser profile can show it: the refusal has to reach a new page
 * load, whose SDK resends the queue without any of the promises the old page was watching.
 */
const PASSWORD = 'synthetic-Passw0rd';
const DOCUMENTS = `${FIRESTORE_EMULATOR}/v1/projects/${PROJECT_ID}/databases/(default)/documents/users`;
// The emulator's admin token stands in for a second device.
const ADMIN = { authorization: 'Bearer owner', 'content-type': 'application/json' };

const banner = (page: Page) => page.getByTestId('unsaved-expenses-warning');

async function put(uid: string, path: string, fields: object): Promise<void> {
  const res = await fetch(`${DOCUMENTS}/${uid}/${path}`, { method: 'PATCH', headers: ADMIN, body: JSON.stringify({ fields }) });
  if (!res.ok) throw new Error(await res.text());
}

async function serverExpenses(uid: string): Promise<{ note: string; amount: number; categoryId: string; deleted?: boolean }[]> {
  const body = await fetch(`${DOCUMENTS}/${uid}/expenses`, { headers: ADMIN }).then(res => res.json());
  return (body.documents ?? []).map(({ fields }: { fields: Record<string, Record<string, string>> }) => ({
    note: fields.note.stringValue,
    amount: Number(fields.amount.doubleValue ?? fields.amount.integerValue),
    categoryId: fields.categoryId.stringValue,
    ...(fields.deleted && { deleted: Boolean(fields.deleted.booleanValue) }),
  }));
}

const category = (name: string, sortOrder: number) => ({
  name: { stringValue: name }, iconName: { stringValue: 'x' }, colorInt: { integerValue: '1' },
  sortOrder: { integerValue: String(sortOrder) }, transactionType: { stringValue: 'expense' }, updatedAt: { integerValue: '1' },
});

async function createAccount(name: string): Promise<{ email: string; uid: string }> {
  const email = `unsaved-${name}-${Date.now()}@example.test`;
  const uid = await createVerifiedUser(email, PASSWORD);
  await put(uid, 'categories/food', category('Food', 0));
  await put(uid, 'categories/travel', category('Travel', 1));
  await put(uid, 'meta/dedupe', {
    categoriesDeduped: { booleanValue: true }, orphanScanVersion: { integerValue: '1' }, orphansScannedAt: { integerValue: '1' },
  });
  return { email, uid };
}

/** Another device finished a Replace: writes queued before it carry an outdated fence. */
const replaceElsewhere = (uid: string) => put(uid, 'meta/restoreOperation', {
  operationId: { stringValue: 'replace_other_device' }, ownerUid: { stringValue: uid }, mode: { stringValue: 'replace' },
  backupFingerprint: { stringValue: 'f' }, phase: { stringValue: 'COMPLETED' }, createdAt: { integerValue: '1' },
  updatedAt: { integerValue: '2' }, dismissed: { booleanValue: true },
});

const LUNCH = { amount: 42.5, dateMillis: Date.now(), categoryId: 'food', note: 'lunch', transactionType: 'expense' };

/** A transaction the account already has. */
const seedLunch = (uid: string) => put(uid, 'expenses/lunch', {
  amount: { doubleValue: LUNCH.amount }, dateMillis: { integerValue: String(LUNCH.dateMillis) }, categoryId: { stringValue: 'food' },
  note: { stringValue: 'lunch' }, transactionType: { stringValue: 'expense' }, updatedAt: { integerValue: '1000' },
});

/** What the edit form or the delete button does to it, while the page is offline. */
async function changeOffline(context: BrowserContext, page: Page, uid: string, how: 'edit' | 'delete'): Promise<void> {
  await expect(page.getByText('lunch').first()).toBeVisible();
  await context.setOffline(true);
  const queued = await page.evaluate(async ({ uid, how, row }) => {
    const { deleteSavedExpense, writeExpense } = await import(/* @vite-ignore */ '/src/services/expenseSubmission.ts' as string);
    const { queuedWriteCount } = await import(/* @vite-ignore */ '/src/services/queuedWrites.ts' as string);
    if (how === 'delete') await deleteSavedExpense('lunch', uid);
    else await writeExpense({ uid, expenseId: 'lunch', payload: { ...row, note: 'team lunch' }, original: { ...row, id: 'lunch' } });
    return queuedWriteCount(uid);
  }, { uid, how, row: LUNCH });
  expect(queued).toBe(1);
}

/** The write path the Save button uses; the page is offline, so the write only queues. */
async function saveOffline(context: BrowserContext, page: Page, uid: string, note: string): Promise<void> {
  await context.setOffline(true);
  const state = await page.evaluate(async ({ uid, note }) => {
    const { writeExpense } = await import(/* @vite-ignore */ '/src/viewmodels/useAddTransactionViewModel.ts' as string);
    const { queuedWriteCount } = await import(/* @vite-ignore */ '/src/services/queuedWrites.ts' as string);
    await writeExpense({ uid, payload: { amount: 42.5, dateMillis: Date.now(), categoryId: 'food', note, transactionType: 'expense' } });
    return queuedWriteCount(uid);
  }, { uid, note });
  expect(state).toBe(1);
}

const journal = (page: Page) => page.evaluate(() => new Promise<Record<string, unknown>[]>((resolve, reject) => {
  const open = indexedDB.open('ausgegeben-operations');
  open.onerror = () => reject(open.error);
  open.onsuccess = () => {
    const all = open.result.transaction('pendingExpenseSubmissions').objectStore('pendingExpenseSubmissions').getAll();
    all.onsuccess = () => { open.result.close(); resolve(all.result); };
    all.onerror = () => reject(all.error);
  };
}));

/** Unsent writes in the SDK's own store. An offline save returns just before it gets there. */
const storedWrites = (page: Page) => page.evaluate(async () => {
  const name = (await indexedDB.databases()).find(db => db.name?.startsWith('firestore'))?.name;
  if (!name) return 0;
  return new Promise<number>((resolve, reject) => {
    const open = indexedDB.open(name);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const count = open.result.transaction('mutations').objectStore('mutations').count();
      count.onsuccess = () => { open.result.close(); resolve(count.result); };
      count.onerror = () => reject(count.error);
    };
  });
});

test.describe('a transaction saved offline and synced by the next page load', () => {
  test.setTimeout(90_000);

  /** Writes offline on a trusted device, closes the browser, changes the server, reopens. */
  async function reopenAfter(
    profile: string, baseURL: string | undefined, name: string, whileClosed: (uid: string) => Promise<unknown>,
    change?: 'edit' | 'delete',
  ): Promise<{ context: BrowserContext; page: Page; uid: string }> {
    const { email, uid } = await createAccount(name);
    if (change) await seedLunch(uid);
    const before = await serverExpenses(uid);
    const launch = () => chromium.launchPersistentContext(profile, { baseURL });
    const first = await launch();
    const firstPage = await first.newPage();
    await seedScopedTrust(firstPage, uid);
    await signIn(firstPage, email, PASSWORD, true);
    await expect(firstPage.getByText(en.navRecord).first()).toBeVisible();
    await firstPage.waitForTimeout(2_000); // let the shell load its on-demand modules
    await (change ? changeOffline(first, firstPage, uid, change) : saveOffline(first, firstPage, uid, 'lunch offline'));
    await expect.poll(() => storedWrites(firstPage)).toBe(1);
    await first.close();
    expect(await serverExpenses(uid)).toEqual(before);
    await whileClosed(uid);

    const context = await launch();
    const page = await context.newPage();
    await page.goto('/');
    await page.locator('#app-main').waitFor({ state: 'attached', timeout: 20_000 });
    return { context, page, uid };
  }

  test('lands without a warning when nothing changed', async ({ baseURL }, info) => {
    const { context, page, uid } = await reopenAfter(info.outputPath('profile'), baseURL, 'control', async () => {});
    try {
      await expect(page.getByText('lunch offline').first()).toBeVisible();
      await expect.poll(() => serverExpenses(uid)).toHaveLength(1);
      await expect.poll(() => journal(page)).toEqual([]);
      await expect(banner(page)).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  test('is offered again after another device replaced the data', async ({ baseURL }, info) => {
    const { context, page, uid } = await reopenAfter(info.outputPath('profile'), baseURL, 'replaced', replaceElsewhere);
    try {
      await expect(banner(page)).toContainText('lunch offline', { timeout: 20_000 });
      await expect(banner(page)).toContainText('42.50');
      expect(await serverExpenses(uid)).toEqual([]);
      await banner(page).getByRole('button', { name: en.unsavedRetry }).click();
      await expect(page.locator('#txn-amount')).toHaveValue('42.50');
      await page.getByRole('button', { name: en.actionSave, exact: true }).click();
      await expect(banner(page)).toHaveCount(0);
      expect(await serverExpenses(uid)).toEqual([{ note: 'lunch offline', amount: 42.5, categoryId: 'food' }]);
      expect(await journal(page)).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test('an edit or deletion that lands is not listed', async ({ baseURL }, info) => {
    for (const how of ['edit', 'delete'] as const) {
      const { context, page, uid } = await reopenAfter(info.outputPath(how), baseURL, `lands-${how}`, async () => {}, how);
      try {
        await expect.poll(async () => (await serverExpenses(uid))[0])
          .toMatchObject(how === 'edit' ? { note: 'team lunch' } : { deleted: true });
        await expect.poll(() => journal(page)).toEqual([]);
        await expect(banner(page)).toHaveCount(0);
      } finally {
        await context.close();
      }
    }
  });

  test('a refused edit is offered again with its new values', async ({ baseURL }, info) => {
    const { context, page, uid } = await reopenAfter(info.outputPath('profile'), baseURL, 'edit', replaceElsewhere, 'edit');
    try {
      await expect(banner(page)).toContainText(`${en.unsavedEdited} · `, { timeout: 20_000 });
      await expect(banner(page)).toContainText('team lunch');
      expect(await serverExpenses(uid)).toMatchObject([{ note: 'lunch' }]);
      // Another device changes a field the edit did not touch: trying again must keep that.
      await put(uid, 'expenses/lunch?updateMask.fieldPaths=amount', { amount: { doubleValue: 50 } });
      await expect(page.getByText('50.00').first()).toBeVisible();
      await banner(page).getByRole('button', { name: en.unsavedRetry }).click();
      await expect(page.locator('#txn-amount')).toHaveValue('50.00');
      await page.getByRole('button', { name: en.actionSave, exact: true }).click();
      await expect(banner(page)).toHaveCount(0);
      expect(await serverExpenses(uid)).toEqual([{ note: 'team lunch', amount: 50, categoryId: 'food' }]);
      expect(await journal(page)).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test('a refused deletion is offered again', async ({ baseURL }, info) => {
    const { context, page, uid } = await reopenAfter(info.outputPath('profile'), baseURL, 'delete', replaceElsewhere, 'delete');
    try {
      await expect(banner(page)).toContainText(`${en.unsavedDeleted} · `, { timeout: 20_000 });
      expect(await serverExpenses(uid)).toEqual([{ note: 'lunch', amount: 42.5, categoryId: 'food' }]);
      await banner(page).getByRole('button', { name: en.unsavedRetry }).click();
      await expect(banner(page)).toHaveCount(0);
      expect(await serverExpenses(uid)).toMatchObject([{ deleted: true }]);
      expect(await journal(page)).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test('asks for another category when its own was removed', async ({ baseURL }, info) => {
    const { context, page, uid } = await reopenAfter(info.outputPath('profile'), baseURL, 'category', (owner) => (
      fetch(`${DOCUMENTS}/${owner}/categories/food`, { method: 'DELETE', headers: ADMIN })
    ));
    try {
      await banner(page).getByRole('button', { name: en.unsavedRetry }).click({ timeout: 20_000 });
      await expect(page.getByText(en.errorChooseCategory)).toBeVisible();
      await page.locator('.add-txn__cat', { hasText: 'Travel' }).click();
      await page.getByRole('button', { name: en.actionSave, exact: true }).click();
      await expect(banner(page)).toHaveCount(0);
      expect(await serverExpenses(uid)).toEqual([{ note: 'lunch offline', amount: 42.5, categoryId: 'travel' }]);
    } finally {
      await context.close();
    }
  });

  test('stays listed until it is discarded, and blocks sign-out', async ({ baseURL }, info) => {
    const { context, page, uid } = await reopenAfter(info.outputPath('profile'), baseURL, 'discard', replaceElsewhere);
    try {
      await expect(banner(page)).toContainText('lunch offline', { timeout: 20_000 });
      const signOut = await page.evaluate(async () => {
        const { authService } = await import(/* @vite-ignore */ '/src/services/authService.ts' as string);
        return authService.signOut().then(() => 'signed out', (error: Error) => error.message);
      });
      expect(signOut).toBe('unsaved_sign_out_transactions');
      await page.reload();
      await expect(banner(page)).toContainText('lunch offline', { timeout: 20_000 });
      await banner(page).getByRole('button', { name: en.unsavedDiscard }).click();
      await page.getByRole('alertdialog').getByRole('button', { name: en.unsavedDiscard }).click();
      await expect(banner(page)).toHaveCount(0);
      expect(await journal(page)).toEqual([]);
      expect(await serverExpenses(uid)).toEqual([]);
    } finally {
      await context.close();
    }
  });
});

test('without Trusted Device a refused transaction stays in the tab, and never on disk', async ({ context, page }) => {
  test.setTimeout(60_000);
  const { email, uid } = await createAccount('memory');
  await signIn(page, email, PASSWORD);
  await expect(page.getByText(en.navRecord).first()).toBeVisible();
  await page.waitForTimeout(2_000);
  await saveOffline(context, page, uid, 'private note');
  const queued = await journal(page);
  expect(queued).toHaveLength(1);
  expect(JSON.stringify(queued)).not.toMatch(/private note|42\.5/);

  await replaceElsewhere(uid);
  await context.setOffline(false);
  await expect(banner(page)).toContainText('private note', { timeout: 30_000 });
  expect(await journal(page)).toEqual([]);
  await banner(page).getByRole('button', { name: en.unsavedRetry }).click();
  await page.getByRole('button', { name: en.actionSave, exact: true }).click();
  await expect(banner(page)).toHaveCount(0);
  expect(await serverExpenses(uid)).toHaveLength(1);
});
