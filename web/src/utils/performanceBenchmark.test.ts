import { describe, it, expect } from 'vitest';
import type { Category, Expense, TransactionType } from '@/models/types';
import {
  computeAllTimeAverages,
  computeCashFlowTrend,
  computeDayTotals,
  computeTotals,
  exportCsv,
  groupByCategory,
} from '@/utils/analytics';
import { categoryBudgetProgress, type CategoryBudget } from '@/services/categoryBudgets';
import { createBackup, validateBackup } from '@/services/backupFormat';
import { buildRecordList } from '@/viewmodels/useRecordViewModel';
import { groupRecordRows } from '@/utils/recordGrouping';

const BENCHMARK_SIZES = [100, 1_000, 10_000, 30_000] as const;

const CATEGORIES: Category[] = [
  { id: 'cat-food', name: 'Food & Dining', iconName: 'restaurant', colorInt: 0xff4caf50 | 0, transactionType: 'expense', sortOrder: 0, updatedAt: 1_700_000_000_000 },
  { id: 'cat-rent', name: 'Housing', iconName: 'home', colorInt: 0xff2196f3 | 0, transactionType: 'expense', sortOrder: 1, updatedAt: 1_700_000_000_000 },
  { id: 'cat-transit', name: 'Transport', iconName: 'directions_transit', colorInt: 0xffff9800 | 0, transactionType: 'expense', sortOrder: 2, updatedAt: 1_700_000_000_000 },
  { id: 'cat-health', name: 'Health', iconName: 'medical_services', colorInt: 0xffe91e63 | 0, transactionType: 'expense', sortOrder: 3, updatedAt: 1_700_000_000_000 },
  { id: 'cat-fun', name: 'Leisure', iconName: 'sports_esports', colorInt: 0xff9c27b0 | 0, transactionType: 'expense', sortOrder: 4, updatedAt: 1_700_000_000_000 },
  { id: 'cat-utils', name: 'Utilities', iconName: 'bolt', colorInt: 0xff00bcd4 | 0, transactionType: 'expense', sortOrder: 5, updatedAt: 1_700_000_000_000 },
  { id: 'cat-salary', name: 'Salary', iconName: 'payments', colorInt: 0xff8bc34a | 0, transactionType: 'income', sortOrder: 6, updatedAt: 1_700_000_000_000 },
  { id: 'cat-freelance', name: 'Freelance', iconName: 'work', colorInt: 0xff009688 | 0, transactionType: 'income', sortOrder: 7, updatedAt: 1_700_000_000_000 },
  { id: 'cat-transfer', name: 'Savings Transfer', iconName: 'swap_horiz', colorInt: 0xff607d8b | 0, transactionType: 'transfer', sortOrder: 8, updatedAt: 1_700_000_000_000 },
];

const BUDGETS: CategoryBudget[] = CATEGORIES.filter((c) => c.transactionType === 'expense').map((c, idx) => ({
  categoryId: c.id,
  monthlyLimit: 300 + idx * 150,
  warningThresholdPercent: 80,
  updatedAt: 1_700_000_000_000,
}));

const EXPENSE_CAT_IDS = CATEGORIES.filter((c) => c.transactionType === 'expense').map((c) => c.id);
const INCOME_CAT_IDS = CATEGORIES.filter((c) => c.transactionType === 'income').map((c) => c.id);
const NOTES = [
  'Weekly grocery run at market',
  'Monthly transit pass renewal',
  'Coffee and pastry with team',
  'Electricity and internet bill',
  'Client invoice settlement',
  'Transfer to emergency fund',
];

function makeDataset(count: number): Expense[] {
  const baseMillis = Date.UTC(2023, 0, 1, 9, 0, 0);
  const spanDays = 36 * 30;
  let seed = 0x1a2b3c4d;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };

  const rows: Expense[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const r = nextRand();
    let transactionType: TransactionType = 'expense';
    let categoryId = EXPENSE_CAT_IDS[i % EXPENSE_CAT_IDS.length];
    let amountCents = 150 + Math.floor(r * 25_000);
    if (i % 10 === 0) {
      transactionType = 'income';
      categoryId = INCOME_CAT_IDS[i % INCOME_CAT_IDS.length];
      amountCents = 50_000 + Math.floor(r * 250_000);
    } else if (i % 15 === 0) {
      transactionType = 'transfer';
      categoryId = 'cat-transfer';
      amountCents = 10_000 + Math.floor(r * 80_000);
    }
    const dayOffset = Math.floor((i / count) * spanDays);
    const dateMillis = baseMillis + dayOffset * 86_400_000 + (i % 12) * 3_600_000;
    rows[i] = {
      id: `exp-${String(i).padStart(6, '0')}`,
      amount: amountCents / 100,
      dateMillis,
      categoryId,
      note: NOTES[i % NOTES.length],
      transactionType,
      updatedAt: dateMillis + 1_000,
      deleted: false,
    };
  }
  return rows;
}

function measureMs<T>(fn: () => T): { ms: number; result: T } {
  const t0 = performance.now();
  const result = fn();
  return { ms: performance.now() - t0, result };
}

describe('Synthetic transaction scale benchmarks (100 / 1k / 10k / 30k)', () => {
  it.each(BENCHMARK_SIZES)('processes %i transactions cleanly within latency budgets', (size) => {
    const expenses = makeDataset(size);
    const todayMillis = Date.UTC(2025, 11, 15, 12, 0, 0);

    const unfilteredList = measureMs(() => {
      const built = buildRecordList({
        expenses,
        typeFilter: 'all',
        sortOrder: 'date_desc',
        categories: CATEGORIES,
        locale: 'en',
      });
      return groupRecordRows({
        expenses: built.expenses,
        sortOrder: 'date_desc',
        dayTotalsByLabel: built.dayTotalsByLabel,
        locale: 'en',
        todayMillis,
      });
    });

    const recordPipeline = measureMs(() => {
      const built = buildRecordList({
        expenses,
        typeFilter: 'expense',
        categoryIdsFilter: ['cat-food', 'cat-rent', 'cat-transit'],
        searchQuery: 'grocery',
        minAmount: 5,
        maxAmount: 500,
        sortOrder: 'date_desc',
        categories: CATEGORIES,
        locale: 'en',
      });
      return groupRecordRows({
        expenses: built.expenses,
        sortOrder: 'date_desc',
        dayTotalsByLabel: built.dayTotalsByLabel,
        locale: 'en',
        todayMillis,
      });
    });

    const analyticsPipeline = measureMs(() => {
      const totals = computeTotals(expenses);
      const byCat = groupByCategory(expenses, 'expense');
      const dayTotals = computeDayTotals(expenses);
      const trend = computeCashFlowTrend(expenses, 'all_time');
      const averages = computeAllTimeAverages(expenses);
      const budgets = categoryBudgetProgress(BUDGETS, CATEGORIES, expenses, todayMillis);
      return { totals, byCat, dayTotals, trend, averages, budgets };
    });

    const backupPipeline = measureMs(() => {
      const backup = createBackup({
        preferences: { currency: 'EUR', monthlyBudget: 2500, locale: 'en', themeMode: 'system' },
        categories: CATEGORIES,
        expenses,
        appVersion: '2.1.25',
        categoryBudgets: BUDGETS,
      });
      const serialized = JSON.stringify(backup);
      const validated = validateBackup(JSON.parse(serialized));
      return { bytes: serialized.length, valid: validated.valid };
    });

    const csvPipeline = measureMs(() => exportCsv(expenses, CATEGORIES, 'Unknown'));

    expect(unfilteredList.result.length).toBeGreaterThan(0);
    expect(recordPipeline.result.length).toBeGreaterThan(0);
    expect(analyticsPipeline.result.totals.totalExpenses).toBeGreaterThan(0);
    expect(analyticsPipeline.result.totals.totalIncome).toBeGreaterThan(0);
    expect(analyticsPipeline.result.budgets).toHaveLength(BUDGETS.length);
    expect(backupPipeline.result.valid).toBe(true);
    expect(csvPipeline.result.split('\n')).toHaveLength(size + 1);

    // Generous regression ceilings so CI never flakes while still catching O(n^2) regressions.
    const maxPipelineMs = size >= 30_000 ? 5_000 : size >= 10_000 ? 2_000 : 1_000;
    expect(unfilteredList.ms).toBeLessThan(maxPipelineMs);
    expect(recordPipeline.ms).toBeLessThan(maxPipelineMs);
    expect(analyticsPipeline.ms).toBeLessThan(maxPipelineMs);
    expect(backupPipeline.ms).toBeLessThan(maxPipelineMs * 2);
    expect(csvPipeline.ms).toBeLessThan(maxPipelineMs);

    if (process.env.BENCH_VERBOSE === '1') {
      console.log(
        `[BENCH n=${size}] fullSort+group=${unfilteredList.ms.toFixed(1)}ms filteredRecord=${recordPipeline.ms.toFixed(1)}ms ` +
        `analytics=${analyticsPipeline.ms.toFixed(1)}ms backup+validate=${backupPipeline.ms.toFixed(1)}ms ` +
        `(${(backupPipeline.result.bytes / 1024).toFixed(0)} KiB) csv=${csvPipeline.ms.toFixed(1)}ms`,
      );
    }
  });
});
