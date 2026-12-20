import { expect, test } from '@playwright/test';
import { en } from '../src/i18n/en';
import { createVerifiedUser, FIRESTORE_EMULATOR, PROJECT_ID, resetAuthEmulator, resetFirestoreEmulator, signIn } from './helpers';

test.use({ timezoneId: 'Europe/Berlin' });

for (const scenario of [
  { day: 30, amount: 0.14, budget: 0.10, expected: '€0.14' },
  { day: 31, amount: 100, budget: 120, expected: '€100.00' },
]) {
  test(`shows sound spending pace on December ${scenario.day}`, async ({ page, request }) => {
    await resetAuthEmulator();
    await resetFirestoreEmulator();
    const email = 'pace-fixture@example.test';
    const password = 'Synthetic-profile-42';
    const uid = await createVerifiedUser(email, password);
    const documents = `projects/${PROJECT_ID}/databases/(default)/documents`;
    const date = Date.parse(`2026-12-${scenario.day}T12:00:00+01:00`);
    const revision = String(Date.now());
    const str = (stringValue: string) => ({ stringValue });
    const int = (value: string | number) => ({ integerValue: String(value) });
    const write = (path: string, fields: Record<string, unknown>) => ({
      update: { name: `${documents}/users/${uid}/${path}`, fields },
    });
    const seeded = await request.post(`${FIRESTORE_EMULATOR}/v1/${documents}:commit`, {
      headers: { authorization: 'Bearer owner' },
      data: { writes: [
        write('categories/0', {
          name: str('Synthetic expense'), iconName: str('home'), colorInt: int(-1),
          sortOrder: int(0), transactionType: str('expense'), updatedAt: int(revision),
        }),
        write('expenses/actual', {
          amount: { doubleValue: scenario.amount }, dateMillis: int(date),
          categoryId: str('0'), note: str('Synthetic expense'), transactionType: str('expense'), updatedAt: int(revision),
        }),
        write('settings/preferences', {
          currency: str('EUR'), locale: str('en'), themeMode: str('system'), monthlyBudget: { doubleValue: scenario.budget },
          analyticsPeriod: str('month:2026-12'), onboardingComplete: { booleanValue: true },
          dailyReminder: { booleanValue: false }, reminderHour: int(19), reminderMinute: int(0), updatedAt: int(revision),
        }),
      ] },
    });
    expect(seeded.ok()).toBe(true);
    await signIn(page, email, password);
    await page.clock.setFixedTime(date);
    await page.getByRole('button', { name: en.navInsights }).click();
    const card = page.locator('.insights-metric-card').filter({ hasText: en.insightsPaceTitle });
    await expect(card).toBeVisible();
    await expect(card.locator('.insights-metric-card__stat').filter({ hasText: en.insightsProjectedTotal }))
      .toContainText(scenario.expected);
    if (scenario.day === 30) {
      await expect(card.getByText(en.insightsOnTrackBudget)).toHaveCount(0);
      await expect(card.locator('.insights-badge--alert')).toContainText('€0.04');
    } else {
      await expect(card.getByText(en.insightsMonthCompleted)).toHaveCount(0);
      await page.clock.setFixedTime(Date.parse('2027-01-01T00:01:00+01:00'));
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect(card.getByText(en.insightsMonthCompleted)).toBeVisible();
    }
  });
}
