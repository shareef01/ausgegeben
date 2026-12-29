import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { collection, doc, getDocFromServer, getDocsFromServer } from 'firebase/firestore';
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
const { recurringRepository } = await import('@/services/recurringRepository');

/**
 * DATA-001: one duplicate used by a recurring item stopped the whole merge, on every start.
 * DATA-002: a budget set on the duplicate was deleted with it.
 */
const category = (name: string, sortOrder: number) => ({ name, iconName: 'x', colorInt: 1, transactionType: 'expense', sortOrder, updatedAt: 1 });
const expense = (categoryId: string) => ({ amount: 5, dateMillis: 1_700_000_000_000, categoryId, note: '', transactionType: 'expense', updatedAt: 1 });
const budget = (monthlyLimit: number) => ({ monthlyLimit, warningThresholdPercent: 70, updatedAt: 1 });
const seed = (docs: Record<string, object>) => rulesEnv().withSecurityRulesDisabled(async (admin) => {
  for (const [path, data] of Object.entries(docs)) await admin.firestore().doc(`users/${TEST_UID}/${path}`).set(data);
});
const recurring = (id: string, categoryId: string) => recurringRepository.save(TEST_UID, {
  id, amount: 700, categoryId, note: id, transactionType: 'expense', frequency: 'monthly', interval: 1, startDate: '2027-06-01',
  endDate: null, timeZone: 'Europe/Berlin', enabled: true, nextIndex: 0, nextDate: '2027-06-01', createdAt: 1, updatedAt: 1,
}, null, 1_700_000_000_000);
const ref = (path: string) => doc(enforcedFirestore(), `users/${TEST_UID}/${path}`);
const read = async (path: string) => (await getDocFromServer(ref(path))).data();
const ids = async (name: string) => (await getDocsFromServer(collection(enforcedFirestore(), 'users', TEST_UID, name))).docs.map((d) => d.id).sort();
const T1 = '550e8400-e29b-41d4-a716-446655440000';
const T2 = '650e8400-e29b-41d4-a716-446655440000';

describe('merging duplicate categories', () => {
  beforeAll(startEnforcedHarness);
  afterAll(stopEnforcedHarness);
  beforeEach(resetEnforcedHarness);

  it('skips only a group whose duplicates each have a recurring item, and does not start over', async () => {
    await seed({
      'categories/food-a': category('Food', 0), 'categories/food-b': category('Food', 1),
      'categories/taxi-a': category('Taxi', 2), 'categories/taxi-b': category('Taxi', 3),
      'expenses/ride': expense('taxi-b'),
    });
    await recurring(T1, 'food-a');
    await recurring(T2, 'food-b');
    await expenseRepository.ensureSeeded();
    expect(await ids('categories')).toEqual(['food-a', 'food-b', 'taxi-a']);
    expect((await read('expenses/ride'))!.categoryId).toBe('taxi-a');
    expect(await read('meta/dedupe')).toMatchObject({ categoriesDeduped: true });

    const again = vi.spyOn(expenseRepository, 'deduplicateCategories');
    await expenseRepository.ensureSeeded();
    expect(again).not.toHaveBeenCalled();
    again.mockRestore();
    // The button in Categories still tries, and names what is left.
    expect(await expenseRepository.deduplicateCategories()).toEqual(['Food']);
    expect((await read('categories/food-b'))!.deletionState).toBeUndefined();
  });

  it('keeps the category that a recurring item uses', async () => {
    await seed({ 'categories/a': category('Food', 0), 'categories/b': category('Food', 1), 'expenses/lunch': expense('a') });
    await recurring(T1, 'b');
    expect(await expenseRepository.deduplicateCategories()).toEqual([]);
    expect(await ids('categories')).toEqual(['b']);
    expect((await read('expenses/lunch'))!.categoryId).toBe('b');
    expect((await read(`recurringTransactions/${T1}`))!.categoryId).toBe('b');
  });

  it.each([
    ['moves the budget to a category without one', { 'categoryBudgets/b': budget(200) }, 200],
    ['keeps the budget the category already has', { 'categoryBudgets/a': budget(90), 'categoryBudgets/b': budget(200) }, 90],
  ])('%s', async (_name, budgets, limit) => {
    await seed({ 'categories/a': category('Food', 0), 'categories/b': category('Food', 1), ...budgets });
    await expenseRepository.deduplicateCategories();
    expect(await ids('categories')).toEqual(['a']);
    expect(await ids('categoryBudgets')).toEqual(['a']);
    expect(await read('categoryBudgets/a')).toMatchObject({ monthlyLimit: limit, warningThresholdPercent: 70 });
  });

  it('still drops the budget of a category that is deleted', async () => {
    await seed({ 'categories/b': category('Food', 1), 'categoryBudgets/b': budget(200), 'expenses/lunch': expense('b') });
    await expenseRepository.deleteCategory('b');
    expect((await read('expenses/lunch'))!.categoryId).toBe('0');
    expect(await ids('categoryBudgets')).toEqual([]);
  });
});
