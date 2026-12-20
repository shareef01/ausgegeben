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
