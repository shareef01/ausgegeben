import { expect, test } from '@playwright/test';
import { en } from '../src/i18n/en';
import { createVerifiedUser, signIn } from './helpers';

test('expense, income and transfer use the same editor and show their amounts in Record', async ({ page }) => {
  const email = 'transaction-entry@example.test';
  const password = 'Synthetic transaction receipt';
  await createVerifiedUser(email, password);
  await signIn(page, email, password);

  for (const [type, amount] of [[en.typeExpense, '45.67'], [en.typeIncome, '1234.56'], [en.typeTransfer, '70.08']] as const) {
    await page.locator('.fab-add:visible').click();
    const editor = page.getByRole('dialog', { name: en.addTransaction });
    await editor.getByRole('radio', { name: type, exact: true }).click();
    await editor.getByRole('textbox', { name: en.addAmountLabel, exact: true }).fill(amount);
    await editor.locator('.add-txn__cat').first().click();
    const note = `Synthetic ${type} entry`;
    await editor.locator('#txn-note').fill(note);
    await editor.getByRole('button', { name: en.actionSave, exact: true }).click();
    await expect(editor).toHaveCount(0);

    const row = page.locator('.transaction-row').filter({ hasText: note });
    await expect(row).toBeVisible();
    const formatted = new Intl.NumberFormat('en', { minimumFractionDigits: 2 }).format(Number(amount));
    await expect(row).toContainText(formatted);
  }
});
