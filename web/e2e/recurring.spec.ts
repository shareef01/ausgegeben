import { test, expect, type Page } from '@playwright/test';
import { en } from '../src/i18n/en';
import { createVerifiedUser, FIRESTORE_EMULATOR, PROJECT_ID, resetAuthEmulator, resetFirestoreEmulator, signIn } from './helpers';

const password = 'correct horse battery staple';
test.beforeEach(async () => { await resetAuthEmulator(); await resetFirestoreEmulator(); });

/** The Settings → Data row (a SettingsRow, so its name also carries the subtitle). */
const launchRow = (page: Page) => page.getByRole('button', { name: new RegExp(`^${en.recurringTitle}`) });
const subscriptionsTile = (scope: ReturnType<Page['getByRole']>) =>
  scope.getByRole('button', { name: en.catSubscriptions, exact: true });

test('Settings recurring controls create, pause, edit and delete without removing records', async ({ page }) => {
  await createVerifiedUser('recurring@example.com', password);
  await signIn(page, 'recurring@example.com', password);
  await page.getByRole('button', { name: en.navSettings }).click();
  await expect(launchRow(page)).toContainText(en.recurringSub);
  await launchRow(page).click();

  const panel = page.getByRole('dialog', { name: en.recurringTitle });
  await expect(panel).toBeVisible();
  await expect(panel).toContainText(en.recurringIntro);
  await expect(panel).toContainText(en.recurringEmpty);
  await panel.getByRole('button', { name: en.recurringNew }).click();

  const editor = page.getByRole('dialog', { name: en.recurringNew });
  await expect(editor).toBeVisible();
  // A new item never starts with a made-up amount.
  await expect(editor.getByLabel(en.addAmountLabel, { exact: true })).toHaveValue('');
  await editor.getByLabel(en.addAmountLabel, { exact: true }).fill('1,234.56');
  await editor.getByLabel(en.noteLabel, { exact: true }).fill('Recurring UI test');
  await subscriptionsTile(editor).click();
  await editor.getByRole('button', { name: en.actionSave, exact: true }).click();
  await expect(editor).toHaveCount(0);

  // Saving catches up on its own: today's occurrence is recorded and "next" moves past today.
  const row = panel.getByTestId('recurring-item').filter({ hasText: 'Recurring UI test' });
  await expect(row).toBeVisible();
  await expect(row).toContainText(en.recurringEveryMonth);
  await expect(row).toContainText('next on');
  await row.getByRole('button', { name: en.recurringPause, exact: true }).click();
  // Pause is an online Firestore transaction; on a loaded emulator host it can take
  // longer than the 5 s locator default while the UI updates from the listener.
  await expect(row).toContainText(en.recurringPaused, { timeout: 15_000 });
  await row.getByRole('button', { name: en.recurringResume, exact: true }).click();
  await expect(row).not.toContainText(en.recurringPaused, { timeout: 15_000 });

  await row.getByRole('button', { name: en.recurringEdit, exact: true }).click();
  const edit = page.getByRole('dialog', { name: en.recurringEditTitle });
  await expect(edit.getByLabel(en.addAmountLabel, { exact: true })).toHaveValue('1234.56');
  await edit.getByLabel(en.addAmountLabel, { exact: true }).fill('17');
  await edit.getByRole('button', { name: en.actionSave, exact: true }).click();
  await expect(row).toContainText('17.00');

  await row.getByRole('button', { name: en.actionDelete, exact: true }).click();
  const confirm = page.getByRole('alertdialog', { name: en.recurringDelete });
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText(en.recurringDeleteMessage);
  await confirm.getByRole('button', { name: en.actionDelete, exact: true }).click();
  await expect(row).toHaveCount(0);
  await panel.getByRole('button', { name: en.actionClose, exact: true }).click();
  await expect(panel).toHaveCount(0);

  await page.getByRole('button', { name: en.navRecord, exact: true }).click();
  await expect(page.getByText('Recurring UI test', { exact: true })).toBeVisible();
});

// SYNC-002: one such item used to stop every other recurring item, with only a general error.
test('an item whose category cannot be used says so and can be moved to another category', async ({ page }) => {
  const owner = await createVerifiedUser('recurring-category@example.com', password);
  await signIn(page, 'recurring-category@example.com', password);
  await page.getByRole('button', { name: en.navSettings }).click();
  await launchRow(page).click();
  const panel = page.getByRole('dialog', { name: en.recurringTitle });
  await panel.getByRole('button', { name: en.recurringNew }).click();
  const editor = page.getByRole('dialog', { name: en.recurringNew });
  await editor.getByLabel(en.addAmountLabel, { exact: true }).fill('12');
  await editor.getByLabel(en.noteLabel, { exact: true }).fill('Stuck item');
  await subscriptionsTile(editor).click();
  await editor.getByRole('button', { name: en.actionSave, exact: true }).click();
  const row = panel.getByTestId('recurring-item').filter({ hasText: 'Stuck item' });
  await expect(row).toContainText('next on');

  // Written past the rules, which never let a client do this to a category in use.
  const root = `${FIRESTORE_EMULATOR}/v1/projects/${PROJECT_ID}/databases/(default)/documents/users/${owner}`;
  const headers = { authorization: 'Bearer owner', 'content-type': 'application/json' };
  const [template] = (await (await fetch(`${root}/recurringTransactions`, { headers })).json()).documents;
  const patch = async (path: string, fields: Record<string, unknown>) => {
    const mask = Object.keys(fields).map((name) => `updateMask.fieldPaths=${name}`).join('&');
    expect((await fetch(`${root}/${path}?${mask}`, { method: 'PATCH', headers, body: JSON.stringify({ fields }) })).ok).toBe(true);
  };
  await patch(`categories/${template.fields.categoryId.stringValue}`, { deletionState: { stringValue: 'deleting' } });
  await patch(`recurringTransactions/${template.name.split('/').pop()}`, {
    startDate: { stringValue: '2026-01-05' }, nextDate: { stringValue: '2026-01-05' }, nextIndex: { integerValue: '0' },
  });
  await page.evaluate(() => window.dispatchEvent(new Event('online')));

  const issue = row.getByTestId('recurring-row-issue');
  await expect(issue).toContainText("its category can't be used right now", { timeout: 15_000 });
  await expect(issue.getByRole('button', { name: en.recurringSkipDate })).toHaveCount(0);

  await row.getByRole('button', { name: en.recurringEdit, exact: true }).click();
  const edit = page.getByRole('dialog', { name: en.recurringEditTitle });
  await edit.getByRole('button', { name: en.catGroceries, exact: true }).click();
  await edit.getByRole('button', { name: en.actionSave, exact: true }).click();
  await expect(edit).toHaveCount(0);
  await expect(issue).toHaveCount(0);
  await expect(page.getByTestId('recurring-issues-warning')).toHaveCount(0);
});

test('escape asks before throwing away an unsaved recurring draft', async ({ page }) => {
  await createVerifiedUser('recurring-draft@example.com', password);
  await signIn(page, 'recurring-draft@example.com', password);
  await page.getByRole('button', { name: en.navSettings }).click();
  await launchRow(page).click();
  const panel = page.getByRole('dialog', { name: en.recurringTitle });
  await panel.getByRole('button', { name: en.recurringNew }).click();
  const editor = page.getByRole('dialog', { name: en.recurringNew });
  await editor.getByLabel(en.addAmountLabel, { exact: true }).fill('42');

  await page.keyboard.press('Escape');
  const confirm = page.getByRole('alertdialog', { name: en.addUnsavedTitle });
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: en.actionCancel, exact: true }).click();
  await expect(editor.getByLabel(en.addAmountLabel, { exact: true })).toHaveValue('42');

  await editor.getByRole('button', { name: en.actionClose, exact: true }).click();
  await page.getByRole('alertdialog', { name: en.addUnsavedTitle }).getByRole('button', { name: en.addDiscard, exact: true }).click();
  await expect(editor).toHaveCount(0);
  await expect(panel).toBeVisible();
  await expect(panel).toContainText(en.recurringEmpty);

  // An untouched draft closes straight away.
  await panel.getByRole('button', { name: en.recurringNew }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: en.recurringNew })).toHaveCount(0);
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
});

test('keyboard escape closes the manager and restores launch-button focus', async ({ page }) => {
  await createVerifiedUser('keyboard@example.com', password);
  await signIn(page, 'keyboard@example.com', password);
  await page.getByRole('button', { name: en.navSettings }).click();
  const launch = launchRow(page);
  await launch.click();
  await expect(page.getByRole('dialog', { name: en.recurringTitle })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: en.recurringTitle })).toHaveCount(0);
  await expect(launch).toBeFocused();
});
