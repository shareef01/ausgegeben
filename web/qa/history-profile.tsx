import { expenseRepository } from '@/repositories/expenseRepository';
import { useAuthStore } from '@/services/authStore';
import { usePreferencesStore } from '@/services/preferencesStore';
import { recurringRepository } from '@/services/recurringRepository';
import { categoryBudgetRepository } from '@/services/categoryBudgets';
import type { Category, Expense } from '@/models/types';
import { MainShell } from '@/views/MainShell';

const count = Number(new URLSearchParams(location.search).get('rows'));
if (![100, 1_000, 10_000, 30_000, 50_000].includes(count)) throw new Error('Invalid synthetic history size');

const category: Category = {
  id: 'food', name: 'Groceries', iconName: 'shopping_cart',
  colorInt: -1531168, sortOrder: 0, transactionType: 'expense',
};
const now = new Date();
const fixture: Expense[] = Array.from({ length: count }, (_, i) => ({
  id: `synthetic-${i}`, amount: 1 + (i % 100),
  dateMillis: new Date(now.getFullYear(), now.getMonth() - i % 24, 1, 12, 0, i % 60).getTime(),
  categoryId: category.id, transactionType: 'expense',
  note: i === 1 ? 'History profile oldest search match' : 'Synthetic grocery purchase',
}));
// The match must remain searchable even when its row is outside the visible page.
fixture[1].dateMillis = new Date(now.getFullYear() - 3, 0, 1, 12).getTime();
fixture.sort((a, b) => b.dateMillis - a.dateMillis);

const stats = { categoryListeners: 0, expenseListeners: 0, expenseSubscriptions: 0, expenseRowsDelivered: 0, saved: 0 };
Object.assign(window, { historyFixtureStats: stats });
const range = (start: number | null, end: number | null) =>
  start == null || end == null ? fixture.slice() : fixture.filter(e => e.dateMillis >= start && e.dateMillis < end);

type Repository = typeof expenseRepository;
expenseRepository.onCategoriesChanged = (callback) => {
  stats.categoryListeners++;
  callback([category]);
  return () => { stats.categoryListeners--; };
};
const listen: Repository['onRecordExpenses'] = (start, end, callback) => {
  const rows = range(start, end);
  stats.expenseListeners++;
  stats.expenseSubscriptions++;
  stats.expenseRowsDelivered += rows.length;
  callback(rows, false, false);
  return () => { stats.expenseListeners--; };
};
expenseRepository.onRecordExpenses = listen;
expenseRepository.onExpensesInRange = (start, end, callback) => listen(start, end, callback);
expenseRepository.getAllCategories = async () => [category];
expenseRepository.insertExpense = async (expense) => {
  const id = `qa-saved-${++stats.saved}`;
  fixture.unshift({ ...expense, id });
  return id;
};
expenseRepository.getExpensesInRange = async (start, end) => range(start, end);
expenseRepository.getAllExpensesCapped = async (max = 5_000) => ({
  items: fixture.slice(0, max), truncated: count > max,
});
recurringRepository.observe = (_uid, callback) => {
  callback([], false, false);
  return () => {};
};
recurringRepository.reconcile = async () => 0;
categoryBudgetRepository.observe = (_uid, callback) => {
  callback([], false, false);
  return () => {};
};
useAuthStore.setState({
  user: { uid: 'qa-ledger', displayName: null, email: 'qa@example.invalid', emailVerified: true },
  ready: true,
});
usePreferencesStore.setState({ locale: 'en', monthlyBudget: 10_000 });

export const HistoryProfileApp = MainShell;
