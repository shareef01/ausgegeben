import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { deleteField, doc, getDocFromServer, updateDoc } from 'firebase/firestore';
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
const { restoreBackup } = await import('@/services/backupRestore');
const { executeReplace, getRestoreOperation, rollbackReplace } = await import('@/services/backupReplace');

/** PRIV-001: a deleted transaction kept its amount, note and date on the server for good. */
const WHEN = 1_750_000_000_000;
const lunch = { amount: 12.5, dateMillis: WHEN, categoryId: 'food', note: 'private note', transactionType: 'expense', updatedAt: WHEN };
const cleared = { amount: 0.01, dateMillis: 946684800000, categoryId: 'food', note: '', transactionType: 'expense', updatedAt: WHEN, deleted: true };
const ref = (id: string) => doc(enforcedFirestore(), `users/${TEST_UID}/expenses/${id}`);
const read = async (id: string) => (await getDocFromServer(ref(id))).data();
const seed = (docs: Record<string, object>) => rulesEnv().withSecurityRulesDisabled(async (admin) => {
  for (const [path, data] of Object.entries(docs)) await admin.firestore().doc(`users/${TEST_UID}/${path}`).set(data);
});
const backup = async () => createBackup({
  preferences: { currency: 'EUR', monthlyBudget: null, locale: 'en', themeMode: 'system' },
  categories: await expenseRepository.getAllCategoriesFromServer(),
  expenses: await expenseRepository.getAllExpensesForBackup(),
  appVersion: 'test',
  categoryBudgets: [],
});
const deleteAndRestart = async (id: string) => {
  await expenseRepository.deleteExpense(id);
  await expenseRepository.ensureSeeded();
};

describe('content of deleted transactions', () => {
  beforeAll(startEnforcedHarness);
  afterAll(stopEnforcedHarness);
  beforeEach(async () => {
    await resetEnforcedHarness();
    await seed({
      'categories/food': { name: 'Food', iconName: 'x', colorInt: 1, transactionType: 'expense', sortOrder: 0, updatedAt: 1 },
      'expenses/lunch': { ...lunch, idempotencyKey: 'key', cloudId: 'c-1', categoryCloudId: 31, receiptImagePath: '/receipt.jpg' },
      'expenses/dinner': lunch,
      'meta/dedupe': { categoriesDeduped: true, orphanScanVersion: 1 },
    });
  });

  it('is removed at the next start; the row stays, and other rows are untouched', async () => {
    // Flagged by the legacy backend, not deleted in the app: the user's history, left alone.
    await seed({ 'expenses/legacy': { ...lunch, deleted: true, cloudId: 'c-2' } });
    await deleteAndRestart('lunch');
    expect(await read('lunch')).toEqual(cleared);
    expect(await read('dinner')).toEqual(lunch);
    expect(await read('legacy')).toEqual({ ...lunch, deleted: true, cloudId: 'c-2' });
  });

  it('does not come back through an edit that another device had queued', async () => {
    const queued = { note: 'edited offline', amount: 99, updatedAt: Date.now(), idempotencyKey: deleteField() };
    await expenseRepository.deleteExpense('lunch');
    await expect(updateDoc(ref('lunch'), queued)).rejects.toMatchObject({ code: 'permission-denied' });
    await expenseRepository.ensureSeeded();
    await expect(updateDoc(ref('lunch'), queued)).rejects.toMatchObject({ code: 'permission-denied' });
    expect(await read('lunch')).toEqual(cleared);
  });

  it('leaves a cleared row that Replace can capture and roll back', async () => {
    const file = await backup();
    await deleteAndRestart('lunch');
    await expect(executeReplace(file, TEST_UID, { failBeforePreferences: true })).rejects.toThrow('FAULT_INJECTED');
    expect(await read('lunch')).toMatchObject({ amount: 12.5, note: 'private note' });
    await rollbackReplace((await getRestoreOperation(TEST_UID))!, TEST_UID);
    expect(await read('lunch')).toMatchObject({ amount: 0.01, note: '', deleted: true });
    expect((await expenseRepository.getAllExpensesForBackup()).map((row) => row.id)).toEqual(['dinner']);
  }, 60_000);

  it('can still be restored from a backup file', async () => {
    const file = await backup();
    await deleteAndRestart('lunch');
    await restoreBackup(file, TEST_UID);
    const restored = await read('lunch');
    expect(restored).toMatchObject({ amount: 12.5, note: 'private note', dateMillis: WHEN });
    expect(restored).not.toHaveProperty('deleted');
  });

  it('does not keep the category from being deleted', async () => {
    await deleteAndRestart('lunch');
    await expenseRepository.deleteCategory('food');
    expect(await read('lunch')).toMatchObject({ categoryId: '0', amount: 0.01, note: '', deleted: true });
  });
});
