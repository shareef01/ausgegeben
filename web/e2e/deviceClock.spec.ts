import { expect, test } from '@playwright/test';
import { en } from '../src/i18n/en';
import { createVerifiedUser, resetAuthEmulator, resetFirestoreEmulator, signIn } from './helpers';

// SYNC-004: the rules refuse a revision more than five minutes ahead of the server, and the
// form only said that saving failed.
test('a device clock that runs fast is named as the reason a save failed', async ({ page }) => {
  await resetAuthEmulator();
  await resetFirestoreEmulator();
  await createVerifiedUser('fast-clock@example.com', 'correct horse battery staple');
  await signIn(page, 'fast-clock@example.com', 'correct horse battery staple');
  await page.locator('.fab-add:visible').click();
  const editor = page.getByRole('dialog', { name: en.addTransaction });
  await editor.getByRole('textbox', { name: en.addAmountLabel, exact: true }).fill('12');
  await editor.locator('.add-txn__cat').first().click();

  await page.clock.setFixedTime(Date.now() + 10 * 60_000);
  await editor.getByRole('button', { name: en.actionSave, exact: true }).click();
  await expect(editor.getByText(en.errorClockFast)).toBeVisible({ timeout: 15_000 });

  // With the clock right again, the same form saves.
  await page.clock.setFixedTime(Date.now());
  await editor.getByRole('button', { name: en.actionSave, exact: true }).click();
  await expect(editor).toHaveCount(0);
});
