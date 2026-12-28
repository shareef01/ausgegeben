import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { collection, getDocsFromServer } from 'firebase/firestore';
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

const { expenseRepository } = await import('@/repositories/expenseRepository');
const { createBackup } = await import('@/services/backupFormat');
const { executeReplace, getRestoreOperation, resumeReplace, rollbackReplace } = await import('@/services/backupReplace');
const { recurringRepository } = await import('@/services/recurringRepository');

/**
 * FIN-001: Replace moves a template back to the backup's date and deletes the charges made
 * since. Their receipts have to go too. Each one says "already recorded", so catch-up would
 * step over those dates and the charges would be missing for good, without a message.
 */
const RENT = '550e8400-e29b-41d4-a716-446655440000';
const LATER = '650e8400-e29b-41d4-a716-446655440000';
const at = (date: string) => Date.parse(`${date}T12:00:00Z`);
const DECEMBER = at('2025-12-15');

const template = (id: string, start: string) => ({
  id, amount: 700, categoryId: 'rent', note: 'Rent', transactionType: 'expense' as const, frequency: 'monthly' as const,
  interval: 1, startDate: start, endDate: null, timeZone: 'Europe/Berlin', enabled: true, nextIndex: 0, nextDate: start,
  createdAt: 1, updatedAt: 1,
});

const rows = async (name: string) =>
  (await getDocsFromServer(collection(enforcedFirestore(), 'users', TEST_UID, name))).docs.map((row) => ({ id: row.id, ...row.data() }) as Record<string, any>);
const charges = async () => (await rows('expenses')).filter((row) => row.deleted !== true)
  .map((row) => new Date(row.dateMillis).toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' })).sort();
const receipts = async () => (await rows('recurringOccurrences')).sort((a, b) => a.id.localeCompare(b.id));

const exportBackup = async () => createBackup({
  preferences: { currency: 'EUR', monthlyBudget: null, locale: 'en', themeMode: 'system' },
  categories: await expenseRepository.getAllCategoriesFromServer(),
  expenses: await expenseRepository.getAllExpensesForBackup(),
  appVersion: 'test',
  categoryBudgets: [],
  recurring: {
    templates: await recurringRepository.getAll(TEST_UID, true),
    receipts: await recurringRepository.getAllReceipts(TEST_UID, true),
  },
});

/** September and October are charged, the backup is taken, November and December follow. */
async function accountWithOlderBackup() {
  await recurringRepository.save(TEST_UID, template(RENT, '2025-09-01'), null, at('2025-08-20'));
  await recurringRepository.reconcile(TEST_UID, at('2025-10-15'));
  const backup = await exportBackup();
  // Made after the backup, so the Replace removes it with everything it recorded.
  await recurringRepository.save(TEST_UID, template(LATER, '2025-11-20'), null, at('2025-11-10'));
  await recurringRepository.reconcile(TEST_UID, DECEMBER);
  expect(await charges()).toEqual(['2025-09-01', '2025-10-01', '2025-11-01', '2025-11-20', '2025-12-01']);
  return backup;
}

describe('replacing with a backup older than the latest recurring charges', () => {
  beforeAll(startEnforcedHarness);
  afterAll(stopEnforcedHarness);
  beforeEach(async () => {
    await resetEnforcedHarness();
    await rulesEnv().withSecurityRulesDisabled(async (admin) => {
      await admin.firestore().doc(`users/${TEST_UID}/categories/rent`).set({
        name: 'Rent', iconName: 'x', colorInt: 1, transactionType: 'expense', sortOrder: 0, updatedAt: 1,
      });
    });
  });

  it('records the later charges again, exactly as the same file does in an empty account', async () => {
    const backup = await accountWithOlderBackup();
    await executeReplace(backup, TEST_UID);
    expect(await charges()).toEqual(['2025-09-01', '2025-10-01']);
    expect((await receipts()).map((row) => row.scheduledDate)).toEqual(['2025-09-01', '2025-10-01']);

    await recurringRepository.reconcile(TEST_UID, DECEMBER);
    const replaced = await charges();
    expect(recurringRepository.getRecurringIssues(TEST_UID)).toEqual([]);
    expect(await recurringRepository.reconcile(TEST_UID, DECEMBER)).toBe(0);
    expect(await charges()).toEqual(replaced);

    await resetEnforcedHarness();
    await executeReplace(backup, TEST_UID);
    await recurringRepository.reconcile(TEST_UID, DECEMBER);
    expect(replaced).toEqual(await charges());
    expect(replaced).toEqual(['2025-09-01', '2025-10-01', '2025-11-01', '2025-12-01']);
  }, 60_000);

  it('does not bring back a charge the user had deleted before the backup', async () => {
    await recurringRepository.save(TEST_UID, template(RENT, '2025-09-01'), null, at('2025-08-20'));
    await recurringRepository.reconcile(TEST_UID, at('2025-10-15'));
    const september = (await rows('expenses')).find((row) => row.dateMillis < at('2025-09-15'))!;
    await expenseRepository.deleteExpense(september.id);
    const backup = await exportBackup();
    await recurringRepository.reconcile(TEST_UID, DECEMBER);

    await executeReplace(backup, TEST_UID);
    await recurringRepository.reconcile(TEST_UID, DECEMBER);
    expect(await charges()).toEqual(['2025-10-01', '2025-11-01', '2025-12-01']);
  }, 60_000);

  it('an interrupted Replace can be resumed after its receipts are gone', async () => {
    const backup = await accountWithOlderBackup();
    await expect(executeReplace(backup, TEST_UID, { failBeforePreferences: true })).rejects.toThrow('FAULT_INJECTED');
    expect(await receipts()).toHaveLength(2);
    await resumeReplace((await getRestoreOperation(TEST_UID))!, backup, TEST_UID);
    await recurringRepository.reconcile(TEST_UID, DECEMBER);
    expect(await charges()).toEqual(['2025-09-01', '2025-10-01', '2025-11-01', '2025-12-01']);
  }, 60_000);

  it('rolling back restores the deleted receipts, so nothing is charged twice', async () => {
    const backup = await accountWithOlderBackup();
    const before = { charges: await charges(), receipts: await receipts() };
    await expect(executeReplace(backup, TEST_UID, { failBeforePreferences: true })).rejects.toThrow('FAULT_INJECTED');
    expect(await receipts()).toHaveLength(2);

    await rollbackReplace((await getRestoreOperation(TEST_UID))!, TEST_UID);
    expect(await receipts()).toEqual(before.receipts);
    expect(await recurringRepository.reconcile(TEST_UID, DECEMBER)).toBe(0);
    expect(await charges()).toEqual(before.charges);
  }, 60_000);
});
