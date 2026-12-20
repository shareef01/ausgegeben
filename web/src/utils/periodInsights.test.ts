import { describe, expect, it } from 'vitest';
import type { Category, Expense } from '@/models/types';
import type { RecurringTemplate } from '@/services/recurrence';
import {
  computePeriodInsights,
  computeSpendingPace,
  splitScheduled,
  startOfTomorrowMillis,
} from '@/utils/analytics';

const categories: Category[] = [
  { id: 'dining', name: 'Dining', iconName: 'restaurant', colorInt: 0xff112233, transactionType: 'expense', sortOrder: 0, updatedAt: 0 },
  { id: 'rent', name: 'Rent', iconName: 'home', colorInt: 0xff445566, transactionType: 'expense', sortOrder: 1, updatedAt: 0 },
];

let seq = 0;
function row(amount: number, date: Date, categoryId = 'dining', transactionType: Expense['transactionType'] = 'expense'): Expense {
  seq += 1;
  return { id: `e${seq}`, amount, dateMillis: date.getTime(), categoryId, note: '', transactionType, updatedAt: 0 } as Expense;
}

// Templates use the zone these tests run in (CI is UTC), so their dates fall on the same
// month edges as the device-local ranges below.
const DEVICE_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

// November 2026 is in progress on the 14th, mid-afternoon.
const NOV: [number, number] = [new Date(2026, 10, 1).getTime(), new Date(2026, 11, 1).getTime()];
const NOW = new Date(2026, 10, 14, 15, 30).getTime();

describe('startOfTomorrowMillis / splitScheduled', () => {
  it('cuts at local midnight after today, so anything dated today has happened', () => {
    const cutoff = startOfTomorrowMillis(NOW);
    expect(cutoff).toBe(new Date(2026, 10, 15).getTime());
    const lateToday = row(5, new Date(2026, 10, 14, 23, 59));
    const tomorrow = row(7, new Date(2026, 10, 15, 0, 0));
    const { toDate, scheduled } = splitScheduled([lateToday, tomorrow], cutoff);
    expect(toDate).toEqual([lateToday]);
    expect(scheduled).toEqual([tomorrow]);
  });
});

describe('computeSpendingPace with scheduled spending', () => {
  it('adds scheduled spending once instead of extrapolating it', () => {
    // 140 over 14 days → 10/day → 300 for 30 days, plus a 1,000 bill due on the 28th.
    const pace = computeSpendingPace(140, NOV, NOW, 2000, 1000);
    expect(pace?.dailyAverage).toBe(10);
    expect(pace?.projectedTotal).toBe(1300);
    expect(pace?.projectedOverBudget).toBeNull();
  });

  it('ignores scheduled spending for a finished month', () => {
    const later = new Date(2026, 11, 5).getTime();
    expect(computeSpendingPace(500, NOV, later, null, 999)?.projectedTotal).toBe(500);
  });
});

describe('computePeriodInsights', () => {
  const priorCut = [row(100, new Date(2026, 9, 3)), row(40, new Date(2026, 9, 10))]; // 1–14 Oct

  it('does not treat a bill dated later this month as already spent (F-1)', () => {
    const current = [
      row(70, new Date(2026, 10, 2)),
      row(70, new Date(2026, 10, 12)),
      row(1069.5, new Date(2026, 10, 28), 'rent'), // logged early, due on the 28th
    ];
    const { pace, comparison } = computePeriodInsights(current, priorCut, categories, NOV, 2000, NOW);

    // Before the fix: 1,209.50 / 14 × 30 = 2,591.79, "over budget".
    expect(pace?.dailyAverage).toBe(10);
    expect(pace?.projectedTotal).toBe(1369.5);
    expect(pace?.projectedOverBudget).toBeNull();

    // 1–14 Nov (140) vs 1–14 Oct (140): no change, not +1,069.50.
    expect(comparison.expenseDelta).toBe(0);
  });

  it('keeps scheduled rows out of the category movers', () => {
    const current = [row(140, new Date(2026, 10, 5)), row(900, new Date(2026, 10, 28), 'rent')];
    const { categoryMovers } = computePeriodInsights(current, priorCut, categories, NOV, null, NOW);
    expect(categoryMovers.map((m) => m.categoryId)).not.toContain('rent');
  });

  it('shows no movers when the prior period has no data (F-2)', () => {
    const current = [row(154.5, new Date(2026, 10, 12))];
    const { comparison, categoryMovers } = computePeriodInsights(current, [], categories, NOV, null, NOW);
    expect(comparison.hasPriorData).toBe(false);
    expect(categoryMovers).toEqual([]);
  });

  it('shows no movers when the prior period holds only transfers', () => {
    const current = [row(154.5, new Date(2026, 10, 12))];
    const prior = [row(50, new Date(2026, 9, 2), 'dining', 'transfer')];
    expect(computePeriodInsights(current, prior, categories, NOV, null, NOW).categoryMovers).toEqual([]);
  });

  it('uses every row of a finished month', () => {
    const later = new Date(2026, 11, 5).getTime();
    const current = [row(100, new Date(2026, 10, 2)), row(900, new Date(2026, 10, 28), 'rent')];
    const prior = [row(1000, new Date(2026, 9, 2))];
    const { comparison, pace, categoryMovers } = computePeriodInsights(current, prior, categories, NOV, null, later);
    expect(comparison.expenseDelta).toBe(0);
    expect(pace?.projectedTotal).toBe(1000);
    expect(categoryMovers.map((m) => m.categoryId)).toContain('rent');
  });
});

describe('computePeriodInsights with recurring bills (I3)', () => {
  const rentTemplate: RecurringTemplate = {
    id: '6f1c2a10-5b7e-4c1d-9a2b-1d3e5f7a9b01', amount: 950, categoryId: 'rent', note: 'Rent',
    transactionType: 'expense', frequency: 'monthly', interval: 1, startDate: '2026-10-01', endDate: null,
    timeZone: DEVICE_ZONE, enabled: true, nextIndex: 2, nextDate: '2026-12-01', createdAt: 1, updatedAt: 1,
  };
  const spent = () => [
    row(950, new Date(2026, 10, 1, 10), 'rent'),
    row(70, new Date(2026, 10, 2)),
    row(70, new Date(2026, 10, 12)),
  ];

  it('counts rent paid on the 1st once instead of as daily spending', () => {
    // Dining 140 over 14 days → 10/day → 300 for 30 days, plus rent 950 once.
    const { pace } = computePeriodInsights(spent(), [], categories, NOV, 1500, NOW, [rentTemplate]);
    expect(pace?.dailyAverage).toBe(10);
    expect(pace?.projectedTotal).toBe(1250);
    expect(pace?.fixedExpenses).toBe(950);
    expect(pace?.projectedOverBudget).toBeNull();
    expect(pace?.actualExpenses).toBe(1090);
  });

  it('keeps the old linear projection when no template matches', () => {
    // 1,090 × 30 / 14, rounded once at the final cent.
    const { pace } = computePeriodInsights(spent(), [], categories, NOV, 1500, NOW, []);
    expect(pace?.projectedTotal).toBe(2335.71);
    expect(pace?.fixedExpenses).toBe(0);
    expect(pace?.projectedOverBudget).toBe(835.71);
  });

  it('does not count a recurring bill twice when it is dated later this month', () => {
    const rows = [row(70, new Date(2026, 10, 2)), row(70, new Date(2026, 10, 12)), row(950, new Date(2026, 10, 28), 'rent')];
    const { pace } = computePeriodInsights(rows, [], categories, NOV, null, NOW, [rentTemplate]);
    expect(pace?.projectedTotal).toBe(1250);
    expect(pace?.fixedExpenses).toBe(0);
  });

  it('ignores a disabled template', () => {
    const { pace } = computePeriodInsights(spent(), [], categories, NOV, null, NOW, [{ ...rentTemplate, enabled: false }]);
    expect(pace?.projectedTotal).toBe(2335.71);
  });
});

describe('computePeriodInsights with bills not recorded yet', () => {
  // Rent is due on the 28th and the materializer has not reached it (cursor at index 1).
  const rentDue: RecurringTemplate = {
    id: '6f1c2a10-5b7e-4c1d-9a2b-1d3e5f7a9b11', amount: 950, categoryId: 'rent', note: 'Rent',
    transactionType: 'expense', frequency: 'monthly', interval: 1, startDate: '2026-10-28', endDate: null,
    timeZone: DEVICE_ZONE, enabled: true, nextIndex: 1, nextDate: '2026-11-28', createdAt: 1, updatedAt: 1,
  };
  const dining = () => [row(70, new Date(2026, 10, 2)), row(70, new Date(2026, 10, 12))];

  it('adds a bill due later this month once', () => {
    // Dining 140 over 14 days → 10/day → 300 for 30 days, plus rent 950 due on the 28th.
    const { pace } = computePeriodInsights(dining(), [], categories, NOV, 1000, NOW, [rentDue]);
    expect(pace?.projectedTotal).toBe(1250);
    expect(pace?.projectedOverBudget).toBe(250);
    expect(pace?.actualExpenses).toBe(140);
  });

  it('does not add it again when the bill was logged ahead for its date', () => {
    const rows = [...dining(), row(950, new Date(2026, 10, 28, 9), 'rent')];
    const { pace } = computePeriodInsights(rows, [], categories, NOV, null, NOW, [rentDue]);
    expect(pace?.projectedTotal).toBe(1250);
  });

  it('does not add it again when the bill was paid by hand earlier in the month', () => {
    // Rent paid on the 10th for the 28th: counted once as a recorded fixed cost, not again as due.
    const rows = [...dining(), row(950, new Date(2026, 10, 10, 9), 'rent')];
    const { pace } = computePeriodInsights(rows, [], categories, NOV, null, NOW, [rentDue]);
    expect(pace?.projectedTotal).toBe(1250);
    expect(pace?.fixedExpenses).toBe(950);
  });

  it('does not add it again when the bill was entered for another day later in the month', () => {
    const rows = [...dining(), row(950, new Date(2026, 10, 26, 9), 'rent')];
    const { pace } = computePeriodInsights(rows, [], categories, NOV, null, NOW, [rentDue]);
    expect(pace?.projectedTotal).toBe(1250);
  });

  it('does not let a row generated for one bill cover another bill with the same amount', () => {
    // Two 950 bills in the same category: one generated on the 1st (cursor past it), one due on the 28th.
    const firstOfMonth: RecurringTemplate = {
      ...rentDue, id: '6f1c2a10-5b7e-4c1d-9a2b-1d3e5f7a9b12', startDate: '2026-10-01', nextIndex: 2, nextDate: '2026-12-01',
    };
    const rows = [...dining(), row(950, new Date(2026, 10, 1), 'rent')];
    const { pace } = computePeriodInsights(rows, [], categories, NOV, null, NOW, [firstOfMonth, rentDue]);
    // 300 extrapolated dining + 950 recorded on the 1st + 950 still due on the 28th.
    expect(pace?.projectedTotal).toBe(2200);
  });

  it('leaves finished months alone', () => {
    const later = new Date(2026, 11, 5).getTime();
    const { pace } = computePeriodInsights(dining(), [], categories, NOV, null, later, [rentDue]);
    expect(pace?.projectedTotal).toBe(140);
  });
});
