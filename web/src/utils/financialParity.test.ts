import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  computeAllTimeAverages,
  computeCashFlowTrend,
  computeDayTotals,
  computePeriodComparison,
  computeSpendingPace,
  computeTotals,
  formatCsvAmount,
  groupByCategory,
  recurringMonthSpending,
} from '@/utils/analytics';
import { formatAmount, parseAmount, SUPPORTED_CURRENCIES } from '@/utils/currency';
import { analyticsDateRangeMillis, dayKey, localDayStartMillis, toDateInputValue } from '@/utils/periodUtils';
import { budgetAllocation, categoryBudgetProgress, type CategoryBudget } from '@/services/categoryBudgets';
import { createBackup } from '@/services/backupFormat';
import type { Category, Expense } from '@/models/types';
import type { RecurringTemplate } from '@/services/recurrence';

/**
 * Cross-platform financial parity: the same synthetic fixture is executed by
 * `app/src/test/java/com/aus/ausgegeben/util/FinancialParityTest.kt` through the Android
 * production functions. Every expectation here is derived by hand from the documented rules
 * in docs/maintenance.md ("Financial and category invariants"), not from either client's
 * output:
 *
 *  - amounts are summed in integer cents, so 0.10 + 0.20 is exactly 0.30;
 *  - transfers count toward neither spending nor income and are excluded from net;
 *  - soft-deleted expenses are excluded from every total and from budget spend;
 *  - a category being migrated is excluded from budget progress, and a budget whose category
 *    no longer exists is dropped;
 *  - day and month buckets follow the device's local calendar.
 *
 * The fixture is anchored to Europe/Berlin because both day bucketing and the DST month
 * length are local-time questions; the Android test pins the same zone.
 */
const fixture = JSON.parse(
  readFileSync(resolve(process.cwd(), '../testdata/financial-parity.json'), 'utf8'),
);
const expected = fixture.expected;

const categories: Category[] = fixture.categories;
const allExpenses: Expense[] = fixture.expenses;
/** The repository contract: soft-deleted rows never reach an aggregate. */
const liveExpenses: Expense[] = allExpenses.filter((e) => !e.deleted);

describe('financial parity fixture (shared with Android FinancialParityTest)', () => {
  const originalTz = process.env.TZ;
  beforeAll(() => {
    process.env.TZ = fixture.timeZone;
  });
  afterAll(() => {
    // `process.env` coerces every value to a string, so assigning `undefined` would leave the
    // literal "undefined" behind as the zone for every later test in this worker. Restore the
    // variable's actual prior state instead.
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  it('sums totals in integer cents and keeps transfers out of spending and net', () => {
    const totals = computeTotals(liveExpenses);
    expect(totals.totalExpenses).toBe(expected.totals.totalExpenses);
    expect(totals.totalIncome).toBe(expected.totals.totalIncome);
    expect(totals.totalTransfers).toBe(expected.totals.totalTransfers);
    expect(totals.transferCount).toBe(expected.totals.transferCount);
    expect(totals.net).toBe(expected.totals.net);
  });

  it('groups category totals per transaction type, keeping an orphaned category row', () => {
    expect(Object.fromEntries(groupByCategory(liveExpenses, 'expense'))).toEqual(
      expected.expenseByCategory,
    );
    expect(Object.fromEntries(groupByCategory(liveExpenses, 'income'))).toEqual(
      expected.incomeByCategory,
    );
    expect(Object.fromEntries(groupByCategory(liveExpenses, 'transfer'))).toEqual(
      expected.transfersByCategory,
    );
  });

  it('buckets day totals by the local calendar, across the year and the DST switch', () => {
    // `dayKey` is web's internal bucket key with a zero-based month (`2026-0-15`), so the
    // fixture's ISO date is converted rather than compared literally.
    const bucketKey = (isoDate: string) => {
      const [y, m, d] = isoDate.split('-').map(Number);
      return `${y}-${m - 1}-${d}`;
    };
    const totals = computeDayTotals(liveExpenses);
    for (const [day, value] of Object.entries(expected.dayTotals) as [
      string,
      { income: number; expense: number },
    ][]) {
      expect(totals[bucketKey(day)], `day ${day}`).toEqual(value);
    }
    // Both clients omit a day whose only rows are transfers: transfers carry no daily
    // total, so there is nothing to show. The fixture still names the day so this parity
    // stays pinned rather than silently regressing on one platform.
    const transferOnly = bucketKey(expected.dayTotalsTransferOnlyDay);
    const transferDay = allExpenses.find((e) => dayKey(e.dateMillis) === transferOnly);
    expect(transferDay?.transactionType).toBe('transfer');
    expect(totals[transferOnly]).toBeUndefined();
    const zeroDays = Object.entries(totals)
      .filter(([, v]) => v.income === 0 && v.expense === 0)
      .map(([k]) => k);
    expect(zeroDays).toEqual([]);

    // Same-day 0.10 + 0.20 must produce exact 0.30 (AUS-A06)
    const exact = expected.dayTotalsExactCentSum;
    const sameDayExpenses: Expense[] = exact.amounts.map((amount: number, i: number) => ({
      id: `exact-${i}`,
      amount,
      dateMillis: exact.dateMillis,
      categoryId: 'cat-food',
      note: 'exact',
      transactionType: 'expense',
    }));
    expect(computeDayTotals(sameDayExpenses)[bucketKey(exact.localDate)]).toEqual({
      income: 0,
      expense: exact.expectedTotal,
    });
  });

  it('averages over the months that actually contain rows', () => {
    expect(computeAllTimeAverages(liveExpenses)).toEqual(expected.allTimeAverages);
  });

  it('computes budget spend, remaining and state from integer cents', () => {
    const budgets: CategoryBudget[] = fixture.budgets;
    // The deleted row is deliberately included in the input: the function, not the caller,
    // must exclude it.
    const progress = categoryBudgetProgress(budgets, categories, allExpenses).map((p) => ({
      categoryId: p.categoryId,
      spent: p.spent,
      remaining: p.remaining,
      overspent: p.overspent,
      percent: p.percent,
      state: p.state,
    }));
    expect(progress).toEqual(expected.budgetProgress);
  });

  it('allocates budgets against the global limit, clamping at zero', () => {
    const budgets: CategoryBudget[] = fixture.budgets;
    for (const alloc of expected.budgetAllocation) {
      const actual = budgetAllocation(budgets, alloc.global);
      expect(actual, `global ${alloc.global}`).toEqual({
        total: alloc.total,
        unallocated: alloc.unallocated,
        overAllocated: alloc.overAllocated,
      });
    }
  });

  it('compares periods on cent-exact deltas and one-decimal percentages', () => {
    const c = expected.periodComparison;
    const actual = computePeriodComparison(
      c.currentExpenses,
      c.currentIncome,
      c.priorExpenses,
      c.priorIncome,
      c.hasPriorData,
    );
    expect(actual.priorExpenses).toBe(c.priorExpensesResult);
    expect(actual.priorIncome).toBe(c.priorIncomeResult);
    expect(actual.expenseDelta).toBe(c.expenseDelta);
    expect(actual.expensePercentageDelta).toBe(c.expensePercentageDelta);
    expect(actual.incomeDelta).toBe(c.incomeDelta);
    expect(actual.incomePercentageDelta).toBe(c.incomePercentageDelta);
    expect(actual.netDelta).toBe(c.netDelta);
  });

  it('projects spending pace for active, past and future months', () => {
    for (const pace of expected.spendingPace) {
      const actual = computeSpendingPace(
        pace.currentExpenses,
        [pace.rangeStart, pace.rangeEnd],
        pace.nowMillis,
        pace.monthlyBudget,
        pace.scheduledExpenses ?? 0,
        pace.fixedExpenses ?? 0,
      );
      expect(actual, pace.case).toEqual({
        daysElapsed: pace.daysElapsed,
        daysInMonth: pace.daysInMonth,
        periodComplete: pace.nowMillis >= pace.rangeEnd,
        dailyAverage: pace.dailyAverage,
        projectedTotal: pace.projectedTotal,
        budget: pace.budget,
        projectedOverBudget: pace.projectedOverBudget,
        actualExpenses: pace.currentExpenses,
        actualOverBudget: pace.currentExpenses > pace.monthlyBudget,
        fixedExpenses: pace.countedFixed ?? 0,
      });
    }
  });

  it('treats one actual row per matching monthly or yearly occurrence as fixed', () => {
    const templates: RecurringTemplate[] = expected.fixedCost.templates;
    for (const c of expected.fixedCost.cases) {
      const now = c.nowMillis ?? 1768474800000;
      const range = analyticsDateRangeMillis(c.month ?? 'month:2026-01', now)!;
      const rows: Expense[] = Array.from({ length: c.copies ?? 1 }, (_, index) => ({
        id: `fixed-${index}`,
        amount: c.amount,
        dateMillis: now,
        categoryId: c.categoryId,
        note: '',
        transactionType: c.transactionType,
      }));
      expect(recurringMonthSpending(templates, rows, now, range[0], range[1]).fixedMinor / 100, c.case)
        .toBe(c.fixed ? c.amount : 0);
    }
  });

  it('adds monthly and yearly bills not recorded yet this month, each once', () => {
    const section = expected.pendingBills;
    const templates: RecurringTemplate[] = section.templates;
    const rows: Expense[] = section.expenses;
    const amounts = recurringMonthSpending(templates, rows, section.nowMillis, section.rangeStart, section.rangeEnd);
    expect(amounts.pendingMinor / 100).toBe(section.total);
    expect(amounts.fixedMinor / 100).toBe(section.recordedFixed);
  });

  // FIN-003: a bill due on the 1st in Berlin is not a bill of the previous month in New York.
  it('counts a bill due on the 1st in that month in another time zone', () => {
    const rent: RecurringTemplate = {
      ...expected.overdueBills.template, startDate: '2026-10-01', timeZone: 'Europe/Berlin', nextIndex: 0, nextDate: '2026-10-01',
    };
    const newYork = (date: string) => Date.parse(`${date}T04:00:00Z`);
    const pending = (from: string, to: string) =>
      recurringMonthSpending([rent], [], newYork('2026-09-20'), newYork(from), newYork(to)).pendingMinor;
    expect(pending('2026-09-01', '2026-10-01')).toBe(0);
    expect(pending('2026-10-01', '2026-11-01')).toBe(Math.round(rent.amount * 100));
  });

  it('carries unrecorded recurring obligations through the due date and reconnect', () => {
    const section = expected.overdueBills;
    const when = (day: number) => new Date(2026, 11, day, 12).getTime();
    for (const c of section.cases) {
      const processed = ['recorded', 'settled', 'deleted'].includes(c.state);
      const templates: RecurringTemplate[] = [{
        ...section.template,
        enabled: c.state !== 'paused',
        startDate: c.state === 'backlog' ? '2020-12-15' : section.template.startDate,
        nextIndex: processed ? 1 : 0,
        nextDate: processed ? '2027-01-15' : c.state === 'backlog' ? '2020-12-15' : '2026-12-15',
      }];
      const rows: Expense[] = ['matched', 'recorded', 'deleted'].includes(c.state) ? [{
        id: 'synthetic-bill', amount: 40, transactionType: 'expense', categoryId: 'cat-rent',
        dateMillis: when(15), note: '', deleted: c.state === 'deleted',
      }] : [];
      const now = when(c.day);
      const range = analyticsDateRangeMillis('month:2026-12', now)!;
      const amounts = recurringMonthSpending(templates, rows, now, range[0], range[1]);
      expect(amounts.pendingMinor / 100, c.case).toBe(c.pending);
      expect(amounts.overdueMinor / 100, c.case).toBe(c.overdue);
      expect(amounts.inferredPayment, c.case).toBe(c.state === 'matched');
      expect(amounts.fixedMinor / 100, c.case).toBe(c.fixed);
    }
  });

  it('steps by local calendar dates across DST, leap days and New Year', () => {
    try {
      for (const c of expected.calendarOffsets) {
        process.env.TZ = c.zone;
        expect(toDateInputValue(localDayStartMillis(Date.parse(c.instant), c.days)), c.zone).toBe(c.localDate);
      }
    } finally {
      process.env.TZ = fixture.timeZone;
    }
  });

  function seededRandom(seed: number) {
    return () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  }

  it.each(expected.seededLedger.sizes as number[])('reconciles independent cent totals for %i rows', (size) => {
    const { seed, startMillis, spanDays } = expected.seededLedger;
    const random = seededRandom(seed);
    const expectedMinor = { expense: 0, income: 0, transfer: 0 };
    const rows: Expense[] = Array.from({ length: size }, (_, i) => {
      const type = i % 17 === 0 ? 'transfer' : i % 10 === 0 ? 'income' : 'expense';
      const next = random();
      const cents = type === 'transfer' ? 10000 + next % 80000
        : type === 'income' ? 50000 + next % 250000 : 150 + next % 25000;
      expectedMinor[type] += cents;
      return {
        id: `seed-${i}`, transactionType: type, amount: cents / 100, note: '',
        categoryId: `seed-category-${i % 7}`,
        dateMillis: startMillis + (i % spanDays) * 86_400_000,
      };
    });
    const start = performance.now();
    const totals = computeTotals(rows);
    const categories = groupByCategory(rows, 'expense');
    const days = computeDayTotals(rows);
    const trend = computeCashFlowTrend(rows, 'all_time');
    const averages = computeAllTimeAverages(rows);
    console.info(`Financial pipeline ${size} rows: ${(performance.now() - start).toFixed(2)} ms`);

    const cents = (amount: number) => Math.round(amount * 100);
    expect(totals.totalExpenses).toBe(expectedMinor.expense / 100);
    expect(totals.totalIncome).toBe(expectedMinor.income / 100);
    expect(totals.totalTransfers).toBe(expectedMinor.transfer / 100);
    expect(totals.net).toBe((expectedMinor.income - expectedMinor.expense) / 100);
    expect([...categories.values()].reduce((acc, amount) => acc + cents(amount), 0)).toBe(expectedMinor.expense);
    expect(Object.values(days).reduce((acc, day) => acc + cents(day.expense), 0)).toBe(expectedMinor.expense);
    expect(trend.reduce((acc, point) => acc + cents(point.expense), 0)).toBe(expectedMinor.expense);
    expect(trend.reduce((acc, point) => acc + cents(point.income), 0)).toBe(expectedMinor.income);
    expect(averages).not.toBeNull();

    expect(computeTotals([...rows].reverse())).toEqual(totals);
    const partitions = [rows.slice(0, 1321), rows.slice(1321)].map((part) => computeTotals(part));
    for (const key of ['totalExpenses', 'totalIncome', 'totalTransfers', 'net'] as const) {
      expect(partitions.reduce((acc, part) => acc + cents(part[key]), 0)).toBe(cents(totals[key]));
    }
    const extra = { ...rows[0], id: 'temporary-transfer', transactionType: 'transfer' as const, amount: 0.01 };
    expect(computeTotals([...rows, extra]).net).toBe(totals.net);
    expect(computeTotals([...rows, extra]).totalTransfers).toBe((expectedMinor.transfer + 1) / 100);
    expect(computeTotals([...rows, extra].filter((row) => row.id !== extra.id))).toEqual(totals);
  });

  it('projects seeded whole-cent amounts once and keeps display currencies value-preserving', () => {
    const { seed, projectionCases } = expected.seededLedger;
    const random = seededRandom(seed);
    for (let i = 0; i < projectionCases; i++) {
      const day = i % 31 + 1;
      const actual = random() % 10000000;
      const fixed = random() % (actual + 1);
      const scheduled = random() % 10000;
      const now = new Date(2026, 11, day, 12).getTime();
      const range = analyticsDateRangeMillis('month:2026-12', now);
      const pace = computeSpendingPace(actual / 100, range, now, null, scheduled / 100, fixed / 100)!;
      const expectedProjection = fixed + scheduled + Math.round((actual - fixed) * 31 / day);
      expect(pace.projectedTotal, `seed ${seed}, case ${i}`).toBe(expectedProjection / 100);
      expect(pace.projectedTotal).toBeGreaterThanOrEqual(actual / 100);
      const value = actual / 100;
      for (const currency of SUPPORTED_CURRENCIES) {
        const numericDisplay = formatAmount(value, currency, true, 'en').replace(/[^0-9.,]/g, '');
        expect(parseAmount(numericDisplay, 'en')).toBe(value);
      }
    }
  });

  it('resolves month ranges at local midnight, including the DST month', () => {
    for (const [key, range] of Object.entries(expected.periodRanges) as [string, number[]][]) {
      expect(analyticsDateRangeMillis(key, 1768474800000), key).toEqual(range);
    }
  });

  it('renders CSV amounts with two decimals at every cent boundary', () => {
    for (const [amount, rendered] of Object.entries(expected.csvAmounts) as [string, string][]) {
      expect(formatCsvAmount(Number(amount)), amount).toBe(rendered);
    }
  });

  it('exports every live row at its exact amount and omits soft-deleted rows', () => {
    const backup = createBackup({
      preferences: { currency: fixture.currency, monthlyBudget: null },
      categories,
      expenses: allExpenses,
      appVersion: 'parity',
      categoryBudgets: fixture.budgets,
      schemaVersion: 3,
    });
    const ids = backup.expenses.map((e) => e.id).sort();
    expect(ids).toEqual([...expected.backupAmounts.includedIds].sort());
    for (const id of expected.backupAmounts.excludedIds) {
      expect(ids).not.toContain(id);
    }
    for (const row of backup.expenses) {
      const source = allExpenses.find((e) => e.id === row.id)!;
      expect(row.amount, row.id).toBe(source.amount);
    }
  });
});
