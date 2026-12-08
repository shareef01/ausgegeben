import { describe, expect, it } from 'vitest';
import type { RecurringTemplate } from '@/services/recurrence';
import { upcomingRecurringExpenses } from '@/utils/upcomingRecurring';

const template = (over: Partial<RecurringTemplate>): RecurringTemplate => ({
  id: '6f1c2a10-5b7e-4c1d-9a2b-1d3e5f7a9b01',
  amount: 10,
  categoryId: 'cat',
  note: '',
  transactionType: 'expense',
  frequency: 'monthly',
  interval: 1,
  startDate: '2026-12-01',
  endDate: null,
  timeZone: 'Europe/Berlin',
  enabled: true,
  nextIndex: 0,
  nextDate: '2026-12-01',
  createdAt: 1,
  updatedAt: 1,
  ...over,
});

describe('upcomingRecurringExpenses', () => {
  it('counts every weekly occurrence in the window, not only the next one', () => {
    const weekly = template({ frequency: 'weekly', amount: 12.5, startDate: '2026-12-10', nextDate: '2026-12-10' });
    const result = upcomingRecurringExpenses([weekly], '2026-12-08', '2027-01-07');
    expect(result.items.map((i) => i.date)).toEqual(['2026-12-10', '2026-12-17', '2026-12-24', '2026-12-31', '2027-01-07']);
    expect(result.count).toBe(5);
    expect(result.total).toBe(62.5);
  });

  it('sums in minor units', () => {
    const daily = template({ frequency: 'daily', amount: 0.1, startDate: '2026-12-08', nextDate: '2026-12-08' });
    expect(upcomingRecurringExpenses([daily], '2026-12-08', '2026-12-10').total).toBe(0.3);
  });

  it('starts at the cursor, skips overdue dates and respects the end date', () => {
    const t = template({ frequency: 'weekly', startDate: '2026-11-03', nextIndex: 4, nextDate: '2026-12-01', endDate: '2026-12-15' });
    // index 4 = Dec 1 (overdue on Dec 8, left to catch-up); Dec 8 and Dec 15 are upcoming; the end date stops it.
    expect(upcomingRecurringExpenses([t], '2026-12-08', '2027-01-07').items.map((i) => i.date)).toEqual(['2026-12-08', '2026-12-15']);
  });

  it('ignores paused templates, income and transfers', () => {
    const rows = [
      template({ enabled: false }),
      template({ id: '6f1c2a10-5b7e-4c1d-9a2b-1d3e5f7a9b02', transactionType: 'income' }),
      template({ id: '6f1c2a10-5b7e-4c1d-9a2b-1d3e5f7a9b03', transactionType: 'transfer' }),
    ];
    expect(upcomingRecurringExpenses(rows, '2026-12-01', '2026-12-31').count).toBe(0);
  });

  it('orders several templates by date and clamps month-end anchors', () => {
    const rent = template({ amount: 950, startDate: '2027-01-31', nextDate: '2027-01-31' });
    const stream = template({ id: '6f1c2a10-5b7e-4c1d-9a2b-1d3e5f7a9b04', amount: 17.99, startDate: '2027-01-15', nextDate: '2027-01-15' });
    const result = upcomingRecurringExpenses([rent, stream], '2027-01-10', '2027-02-28');
    expect(result.items.map((i) => `${i.date}:${i.amount}`)).toEqual(['2027-01-15:17.99', '2027-01-31:950', '2027-02-15:17.99', '2027-02-28:950']);
    expect(result.total).toBe(1935.98);
  });
});
