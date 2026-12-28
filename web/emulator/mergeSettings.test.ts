import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { doc, getDocFromServer } from 'firebase/firestore';
import {
  enforcedFirestore,
  resetEnforcedHarness,
  rulesEnv,
  startEnforcedHarness,
  stopEnforcedHarness,
  TEST_UID,
} from './enforcedHarness';

vi.mock('@/services/firebase', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/firebase')>()),
  getFirebaseFirestore: () => enforcedFirestore(),
}));

const { readMergeSettings, restoreBackup } = await import('@/services/backupRestore');
const { createBackup } = await import('@/services/backupFormat');
const { usePreferencesStore } = await import('@/services/preferencesStore');

/**
 * FIN-002: "add data" also replaced the account's currency and monthly budget. No amount is
 * ever converted, so every existing row was suddenly shown in the file's currency.
 */
const row = (id: string, deleted = false) => ({
  amount: 100, dateMillis: 1_700_000_000_000, categoryId: 'food', note: id, transactionType: 'expense', updatedAt: 1,
  ...(deleted ? { deleted: true } : {}),
});
const file = (currency = 'EUR', monthlyBudget: number | null = null) => createBackup({
  preferences: { currency, monthlyBudget, locale: 'en', themeMode: 'system' },
  categories: [{ id: 'food', name: 'Food', iconName: 'x', colorInt: 1, transactionType: 'expense', sortOrder: 0 }],
  expenses: [{ id: 'from-file', amount: 1, dateMillis: 1_700_000_000_000, categoryId: 'food', note: 'file', transactionType: 'expense' }],
  appVersion: 'test',
});

async function account(rows: Record<string, unknown>, stored = { currency: 'USD', monthlyBudget: 500 as number | null }) {
  await rulesEnv().withSecurityRulesDisabled(async (admin) => {
    const user = admin.firestore().doc(`users/${TEST_UID}`);
    await user.collection('categories').doc('food').set({ name: 'Food', iconName: 'x', colorInt: 1, transactionType: 'expense', sortOrder: 0, updatedAt: 1 });
    for (const [id, data] of Object.entries(rows)) await user.collection('expenses').doc(id).set(data as never);
    await user.collection('settings').doc('preferences').set({
      ...stored, locale: 'en', themeMode: 'system', onboardingComplete: true, dailyReminder: false,
      reminderHour: 19, reminderMinute: 0, analyticsPeriod: 'this_month', updatedAt: 5,
    });
  });
  usePreferencesStore.setState({ ...stored, preferencesUpdatedAt: 5 });
}

async function money() {
  const stored = (await getDocFromServer(doc(enforcedFirestore(), 'users', TEST_UID, 'settings', 'preferences'))).data()!;
  const shown = usePreferencesStore.getState();
  expect({ currency: shown.currency, monthlyBudget: shown.monthlyBudget }).toEqual({ currency: stored.currency, monthlyBudget: stored.monthlyBudget });
  return [stored.currency, stored.monthlyBudget];
}
const added = async () => (await getDocFromServer(doc(enforcedFirestore(), 'users', TEST_UID, 'expenses', 'from-file'))).exists();

describe('currency and monthly budget in a merge', () => {
  beforeAll(startEnforcedHarness);
  afterAll(stopEnforcedHarness);
  beforeEach(resetEnforcedHarness);

  it('stay as they are in an account with transactions', async () => {
    await account({ mine: row('mine') });
    expect(await readMergeSettings(file(), TEST_UID)).toEqual({ inUse: true, currency: 'USD', monthlyBudget: 500 });
    await restoreBackup(file(), TEST_UID);
    expect(await money()).toEqual(['USD', 500]);
    expect(await added()).toBe(true);
  });

  it('come from the file when the user chose that', async () => {
    await account({ mine: row('mine') });
    await restoreBackup(file(), TEST_UID, undefined, { useFileSettings: true });
    expect(await money()).toEqual(['EUR', null]);
  });

  it('keep a budget the file does not have, in the same currency', async () => {
    await account({ mine: row('mine') }, { currency: 'EUR', monthlyBudget: 500 });
    await restoreBackup(file('EUR', null), TEST_UID);
    expect(await money()).toEqual(['EUR', 500]);
  });

  it.each([['without transactions', {}], ['with only deleted ones', { gone: row('gone', true) }]])(
    'come from the file in an account %s', async (_state, rows) => {
      await account(rows);
      expect(await readMergeSettings(file(), TEST_UID)).toMatchObject({ inUse: false });
      await restoreBackup(file('EUR', 750), TEST_UID);
      expect(await money()).toEqual(['EUR', 750]);
    });

  // The first attempt already added rows, so on its own the retry would look like a merge
  // into an account in use and drop the file's settings.
  it.each([['new', {}, ['EUR', 750]], ['used', { mine: row('mine') }, ['USD', 500]]])(
    'follow the state before an interrupted attempt in a %s account', async (_state, rows, expected) => {
      await account(rows);
      const sameFile = file('EUR', 750);
      await expect(restoreBackup(sameFile, TEST_UID, { beforePreferences: () => { throw new Error('INTERRUPTED'); } }))
        .rejects.toThrow('INTERRUPTED');
      expect(await added()).toBe(true);
      expect(await readMergeSettings(sameFile, TEST_UID)).toMatchObject({ inUse: Object.keys(rows).length > 0 });
      await restoreBackup(sameFile, TEST_UID);
      expect(await money()).toEqual(expected);
    });

  it('keep the newest value, from this device or the server', async () => {
    await account({ mine: row('mine') });
    usePreferencesStore.setState({ currency: 'EUR', monthlyBudget: null, preferencesUpdatedAt: 0 }); // not loaded yet
    expect(await readMergeSettings(file('GBP'), TEST_UID)).toEqual({ inUse: true, currency: 'USD', monthlyBudget: 500 });
    await restoreBackup(file('GBP'), TEST_UID);
    expect(await money()).toEqual(['USD', 500]);

    usePreferencesStore.setState({ currency: 'CHF', monthlyBudget: 900, preferencesUpdatedAt: Date.now() + 1000 }); // not synced yet
    await restoreBackup(file('GBP'), TEST_UID);
    expect(await money()).toEqual(['CHF', 900]);
  });
});
