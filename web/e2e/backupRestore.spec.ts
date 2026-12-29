import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import { en } from '../src/i18n/en';
import type { AusgegebenBackup } from '../src/services/backupFormat';
import {
  createVerifiedUser, FIRESTORE_EMULATOR, PROJECT_ID, resetAuthEmulator, resetFirestoreEmulator, signIn,
} from './helpers';

async function downloadBackup(page: Page): Promise<AusgegebenBackup> {
  const pending = page.waitForEvent('download');
  await page.getByText(en.settingsExportBackup, { exact: true }).click();
  const download = await pending;
  return JSON.parse(await readFile((await download.path())!, 'utf8')) as AusgegebenBackup;
}

/** Writes past the rules, for state another device or an older version left behind. */
async function seed(owner: string, path: string, fields: Record<string, unknown>) {
  const response = await fetch(
    `${FIRESTORE_EMULATOR}/v1/projects/${PROJECT_ID}/databases/(default)/documents/users/${owner}/${path}`,
    { method: 'PATCH', headers: { authorization: 'Bearer owner', 'content-type': 'application/json' }, body: JSON.stringify({ fields }) },
  );
  expect(response.ok).toBe(true);
}

// FIN-002: the file's currency and budget used to replace the account's without a word.
test('adding data in another currency asks, and keeps the account settings by default', async ({ page }) => {
  await resetAuthEmulator();
  await resetFirestoreEmulator();
  const email = 'merge-currency@example.test';
  const password = 'Synthetic-profile-42';
  const owner = await createVerifiedUser(email, password);
  await seed(owner, 'categories/food', {
    name: { stringValue: 'Food' }, iconName: { stringValue: 'shopping_bag' }, colorInt: { integerValue: '-1' },
    sortOrder: { integerValue: '0' }, transactionType: { stringValue: 'expense' }, updatedAt: { integerValue: '1700000000000' },
  });
  await seed(owner, 'expenses/mine', {
    amount: { doubleValue: 100 }, dateMillis: { integerValue: '1700000000000' }, categoryId: { stringValue: 'food' },
    note: { stringValue: 'mine' }, transactionType: { stringValue: 'expense' }, updatedAt: { integerValue: '1700000000000' },
  });
  await signIn(page, email, password);
  await page.getByRole('button', { name: en.navSettings }).click();
  const mine = await downloadBackup(page);
  expect(mine.preferences.currency).toBe('EUR');

  const dialog = page.getByRole('alertdialog');
  const choose = (preferences: Partial<AusgegebenBackup['preferences']>) =>
    page.locator('input[accept=".json,application/json"]').nth(0).setInputFiles({
      name: 'merge.json', mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ ...mine, preferences: { ...mine.preferences, ...preferences } })),
    });
  const confirm = async () => {
    await dialog.getByRole('button', { name: en.settingsRestoreBackup, exact: true }).click();
    await expect(dialog).toHaveCount(0);
    return (await downloadBackup(page)).preferences;
  };

  await choose({ currency: 'USD', monthlyBudget: 750 });
  await expect(dialog).toContainText('This backup is in USD, but your account is in EUR.');
  await expect(dialog.getByRole('radio', { name: 'Keep EUR' })).toBeChecked();
  await expect(dialog).toContainText('Your monthly budget stays: not set.');
  expect(await confirm()).toMatchObject({ currency: 'EUR', monthlyBudget: null });

  await choose({ currency: 'USD', monthlyBudget: 750 });
  await dialog.getByRole('radio', { name: 'Switch to USD' }).click();
  await expect(dialog).toContainText('All your existing amounts will be shown in USD. Your monthly budget changes to: $750.00.');
  expect(await confirm()).toMatchObject({ currency: 'USD', monthlyBudget: 750 });

  // The same currency needs no question, only the statement that nothing changes.
  await choose({ currency: 'USD', monthlyBudget: null });
  await expect(dialog).toContainText('Your currency (USD) and monthly budget ($750.00) stay as they are.');
  await expect(dialog.getByRole('radio')).toHaveCount(0);
  expect(await confirm()).toMatchObject({ currency: 'USD', monthlyBudget: 750 });
});

test('exports a versioned backup and round-trips it through Merge and Replace', async ({ page, request }) => {
  test.setTimeout(60_000);
  await resetAuthEmulator();
  await resetFirestoreEmulator();
  const email = 'backup-browser@example.test';
  const password = 'Synthetic-profile-42';
  const owner = await createVerifiedUser(email, password);
  const categoryId = 'synthetic-category';
  const category = await request.patch(
    `${FIRESTORE_EMULATOR}/v1/projects/${PROJECT_ID}/databases/(default)/documents/users/${owner}/categories/${categoryId}`,
    {
      headers: { authorization: 'Bearer owner' },
      data: { fields: {
        name: { stringValue: 'Synthetic category' }, iconName: { stringValue: 'shopping_bag' },
        colorInt: { integerValue: '-16777216' }, sortOrder: { integerValue: '0' },
        transactionType: { stringValue: 'expense' }, updatedAt: { integerValue: '1700000000000' },
      } },
    },
  );
  expect(category.ok()).toBe(true);

  await signIn(page, email, password);
  await page.getByRole('button', { name: en.navSettings }).click();
  const initial = await downloadBackup(page);
  expect(initial).toMatchObject({
    schemaVersion: 3, format: 'ausgegeben-backup', expenses: [],
    categories: expect.arrayContaining([expect.objectContaining({ id: categoryId })]),
  });

  const row = {
    id: 'browser-round-trip', amount: 12.34, dateMillis: 1700000000000,
    categoryId, note: 'Überweisung 🌍', transactionType: 'expense' as const,
  };
  const inputs = page.locator('input[accept=".json,application/json"]');
  const dialog = page.getByRole('alertdialog');
  await inputs.nth(0).setInputFiles({
    name: 'merge.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ ...initial, expenses: [row] })),
  });
  await dialog.getByRole('button', { name: en.settingsRestoreBackup, exact: true }).click();
  await expect(page.getByText(/^Backup restored:/)).toBeVisible();
  const merged = await downloadBackup(page);
  expect(merged.expenses).toEqual([expect.objectContaining(row)]);
  expect(Math.round(merged.expenses[0].amount * 100)).toBe(1234);

  await inputs.nth(1).setInputFiles({
    name: 'replace.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(initial)),
  });
  await dialog.getByRole('button', { name: en.settingsReplaceBackupTitle, exact: true }).click();
  await expect(page.locator('#app-main').getByText(en.settingsReplaceSuccess)).toBeVisible();
  const replaced = await downloadBackup(page);
  expect(replaced.expenses).toEqual([]);
  expect(replaced.categories.map(({ id }) => id).sort()).toEqual(initial.categories.map(({ id }) => id).sort());

  const json = Buffer.from(JSON.stringify(replaced));
  const oversized = Buffer.alloc(10 * 1024 * 1024 + 1, ' ');
  json.copy(oversized);
  await inputs.nth(1).setInputFiles({
    name: 'oversized.json', mimeType: 'application/json', buffer: oversized,
  });
  await expect(page.getByText(en.settingsRestoreFileTooLarge)).toBeVisible();
  await expect(dialog).toHaveCount(0);
});

// OPS-002: a file the user exported is the only backup there is.
test('a month after the last backup the app asks for a new one', async ({ page }) => {
  await resetAuthEmulator();
  await resetFirestoreEmulator();
  const email = 'backup-reminder@example.test';
  const password = 'Synthetic-profile-42';
  const owner = await createVerifiedUser(email, password);
  await signIn(page, email, password);
  const notice = page.getByTestId('backup-reminder');
  await expect(page.getByRole('button', { name: en.navSettings })).toBeVisible();
  await expect(notice).toHaveCount(0); // A new account is left alone.

  const lastBackup = (daysAgo: number) => page.evaluate(([uid, at]) => {
    localStorage.setItem(`ausgegeben-backup-reminder:${uid}`, JSON.stringify({ exportedAt: at }));
  }, [owner, Date.now() - daysAgo * 86_400_000] as const);
  await lastBackup(31);
  await page.reload();
  await expect(notice).toBeVisible();
  await notice.getByRole('button', { name: en.backupReminderLater }).click();
  await expect(notice).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('button', { name: en.navSettings })).toBeVisible();
  await expect(notice).toHaveCount(0);

  await lastBackup(31);
  await page.reload();
  const pending = page.waitForEvent('download');
  await notice.getByRole('button', { name: en.backupReminderExport }).click();
  expect((await pending).suggestedFilename()).toMatch(/^ausgegeben-backup-.*\.json$/);
  await expect(notice).toHaveCount(0);
  await page.getByRole('button', { name: en.navSettings }).click();
  await expect(page.getByText(en.backupLastExported.split('{')[0]!)).toBeVisible();
});
