import { doc, getDocFromServer } from 'firebase/firestore';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import {
  enforcedFirestore,
  productionRules,
  resetEnforcedHarness,
  rulesEnv,
  startHarnessWithRules,
  stopEnforcedHarness,
  TEST_UID,
} from './enforcedHarness';

vi.mock('@/services/firebase', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/firebase')>()),
  getFirebaseFirestore: () => enforcedFirestore(),
}));

const { expenseRepository } = await import('@/repositories/expenseRepository');
const { createBackup } = await import('@/services/backupFormat');
const { executeReplace, getRestoreOperation, rollbackReplace } = await import('@/services/backupReplace');

/**
 * Firestore refuses a write whose rules take more than 1,000 expressions to evaluate. Of all
 * writes the apps make, rolling a failed Replace back over an expense comes closest, and a
 * refusal there leaves the account half restored. So the rules have to keep some room: they
 * must still pass with ten more trivial conditions in front of the expense update. If this
 * fails after a rules change, make that change cheaper instead of lowering the number.
 */
function rulesWithExtraConditions(): string {
  const rules = productionRules();
  const update = rules.indexOf('allow update: if ', rules.indexOf('match /expenses/{expenseId}')) + 'allow update: if '.length;
  const padded = `${rules.slice(0, update)}fiveMore() && fiveMore() && ${rules.slice(update)}`
    .replace('function isSignedIn()', 'function fiveMore() { return true && true && true && true && true; }\n    function isSignedIn()');
  expect(padded.match(/fiveMore\(\)/g)).toHaveLength(3);
  return padded;
}

const WHEN = 1_750_000_000_000;
const plain = { amount: 12.5, dateMillis: WHEN, categoryId: 'food', note: 'private note', transactionType: 'expense' };
/** Every optional field a stored row can have, so every check in validExpense runs. */
const fullest = {
  ...plain, updatedAt: WHEN, id: 'lunch', idempotencyKey: 'key', cloudId: 'c-1', categoryCloudId: 31,
  receiptImagePath: '/receipt.jpg', writeFence: { generation: '', nonce: '12345678-1234-1234-1234-123456789012' },
};

beforeAll(() => startHarnessWithRules(rulesWithExtraConditions()));
afterAll(stopEnforcedHarness);
beforeEach(resetEnforcedHarness);

it.each([
  ['a live', {}],
  ['a deleted', { deleted: true, deleteFence: { generation: '', revision: WHEN } }],
])('rolling back a Replace over %s expense stays clear of the rules expression limit', async (_kind, state) => {
  await rulesEnv().withSecurityRulesDisabled(async (admin) => {
    const user = admin.firestore().doc(`users/${TEST_UID}`);
    await user.collection('categories').doc('food').set({ name: 'Food', iconName: 'x', colorInt: 1, transactionType: 'expense', sortOrder: 0, updatedAt: 1 });
    await user.collection('expenses').doc('lunch').set({ ...fullest, ...state });
  });
  const backup = await createBackup({
    preferences: { currency: 'EUR', monthlyBudget: null, locale: 'en', themeMode: 'system' },
    categories: await expenseRepository.getAllCategoriesFromServer(),
    expenses: [{ ...plain, id: 'lunch', amount: 77, note: 'from the file' }],
    appVersion: 'test',
    categoryBudgets: [],
  });
  const lunch = async () => (await getDocFromServer(doc(enforcedFirestore(), `users/${TEST_UID}/expenses/lunch`))).data();

  await expect(executeReplace(backup, TEST_UID, { failBeforePreferences: true })).rejects.toThrow('FAULT_INJECTED');
  expect(await lunch()).toMatchObject({ amount: 77, note: 'from the file' });
  await rollbackReplace((await getRestoreOperation(TEST_UID))!, TEST_UID);
  const { deleted } = state as { deleted?: boolean };
  expect(await lunch()).toMatchObject({ ...plain, idempotencyKey: 'key', cloudId: 'c-1', ...(deleted ? { deleted } : {}) });
}, 60_000);
