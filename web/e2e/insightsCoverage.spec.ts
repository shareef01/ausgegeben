import { expect, test } from '@playwright/test';
import { en } from '../src/i18n/en';
import { createVerifiedUser, signIn } from './helpers';

test('month Insights discloses cached totals and clears the notice after server confirmation', async ({ page }) => {
  const email = `insights-coverage-${Date.now()}@example.test`;
  const password = 'Synthetic-insights-42';
  await createVerifiedUser(email, password);
  await signIn(page, email, password);
  await page.evaluate(async () => {
    const repoPath = '/src/repositories/expenseRepository.ts';
    const prefsPath = '/src/services/preferencesStore.ts';
    const { expenseRepository } = await import(repoPath);
    const { usePreferencesStore } = await import(prefsPath);
    const now = new Date();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    usePreferencesStore.getState().setAnalyticsPeriod(`month:${now.getFullYear()}-${month}`);
    await expenseRepository.ensureSeeded();
    const category = (await expenseRepository.getAllCategories())
      .find((row: { transactionType: string }) => row.transactionType === 'expense');
    await expenseRepository.insertExpense({
      amount: 7.13, dateMillis: Date.now(), note: 'Synthetic coverage row',
      categoryId: category.id, transactionType: 'expense',
    });
  });
  await page.getByRole('button', { name: en.navInsights }).click();
  const total = page.locator('.insights-summary-dock__row--expense .insights-summary-dock__value');
  await expect(total).toContainText('€7.13');
  const notice = page.getByText('Cached totals and comparisons may be incomplete.', { exact: true });
  await expect(notice).toHaveCount(0);

  const setNetwork = (online: boolean) => page.evaluate(async value => {
    const firebasePath = '/src/services/firebase.ts';
    const { getFirebaseFirestore } = await import(firebasePath);
    const sdkUrl = performance.getEntriesByType('resource').map(e => e.name)
      .find(url => url.includes('/firebase_firestore.js'))!;
    const { disableNetwork, enableNetwork } = await import(sdkUrl);
    await (value ? enableNetwork : disableNetwork)(getFirebaseFirestore());
  }, online);
  await setNetwork(false);
  await expect(notice).toBeVisible();
  await expect(total).toContainText('€7.13');
  await setNetwork(true);
  await expect(notice).toHaveCount(0);
  await expect(total).toContainText('€7.13');
});
