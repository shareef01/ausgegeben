import type {
  Expense,
  Category,
  CashFlowPoint,
  PeriodComparison,
  SpendingPace,
  CategoryMover,
  AllTimeAverages,
} from '@/models/types';
import { analyticsDateRangeMillis, dayKey } from '@/utils/periodUtils';
import { getLocale, localeTag } from '@/i18n';
import { fromMinorUnits, toMinorUnits } from '@/utils/money';
import { localDateAt, occurrenceDate, occurrenceMillis, type RecurringTemplate } from '@/services/recurrence';

export function isExpense(e: { transactionType: string }): boolean {
  return e.transactionType === 'expense';
}

export function isIncome(e: { transactionType: string }): boolean {
  return e.transactionType === 'income';
}

export function isTransfer(e: Expense): boolean {
  return e.transactionType === 'transfer';
}

/**
 * Whether a period has anything a comparison can use. Transfers count toward neither
 * total, so a prior period holding only transfers reads as "no prior data", same as
 * Android's buildInsightsState.
 */
export function hasComparableData(expenses: Expense[]): boolean {
  return expenses.some((e) => isExpense(e) || isIncome(e));
}

/** Local midnight at the start of tomorrow: rows dated at or after it have not happened yet. */
export function startOfTomorrowMillis(nowMillis = Date.now()): number {
  const d = new Date(nowMillis);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0).getTime();
}

/**
 * Split rows at [cutoffMillis] into what has already happened and what is scheduled.
 *
 * People log rent or a bill before it is due, so a month still in progress can hold rows
 * dated later this month. Counting those as spent-so-far made the pace card extrapolate a
 * one-off bill as daily spending, and the "same days last month" comparison measure a whole
 * month against a cut-off one.
 */
export function splitScheduled(expenses: Expense[], cutoffMillis: number): { toDate: Expense[]; scheduled: Expense[] } {
  const toDate: Expense[] = [];
  const scheduled: Expense[] = [];
  for (const e of expenses) (e.dateMillis >= cutoffMillis ? scheduled : toDate).push(e);
  return { toDate, scheduled };
}

/**
 * Rows that count toward a period's totals on [todayMillis]: while the period includes today,
 * rows dated after today are scheduled, not spent, and are left out. A period entirely in the
 * past or future counts everything, as Insights does (`computePeriodInsights`). A null range is
 * "all time", which always includes today.
 *
 * The Record screen uses this for its summary card, budget bar and top category, so a bill
 * logged before it is due no longer inflates "spent" there while Insights leaves it out.
 */
export function rowsCountedToDate(
  expenses: Expense[],
  rangeMillis: [number, number] | null,
  todayMillis: number,
): Expense[] {
  const inProgress = rangeMillis == null || (todayMillis >= rangeMillis[0] && todayMillis < rangeMillis[1]);
  return inProgress ? splitScheduled(expenses, startOfTomorrowMillis(todayMillis)).toDate : expenses;
}

export function computeTotals(expenses: Expense[]) {
  let totalExpensesMinor = 0;
  let totalIncomeMinor = 0;
  let totalTransfersMinor = 0;
  let transferCount = 0;
  for (const e of expenses) {
    const minor = toMinorUnits(e.amount);
    if (isExpense(e)) totalExpensesMinor += minor;
    else if (isIncome(e)) totalIncomeMinor += minor;
    else {
      totalTransfersMinor += minor;
      transferCount += 1;
    }
  }
  return {
    totalExpenses: fromMinorUnits(totalExpensesMinor),
    totalIncome: fromMinorUnits(totalIncomeMinor),
    totalTransfers: fromMinorUnits(totalTransfersMinor),
    /** How many transfer rows contributed to `totalTransfers` (0 when there are none). */
    transferCount,
    net: fromMinorUnits(totalIncomeMinor - totalExpensesMinor),
  };
}

/** Top expense category for the given set (Android computeSpendingInsights parity). */
export function topExpenseCategoryName(
  expenses: Expense[],
  categoryNames: Map<string, string> | Record<string, string>,
): string | null {
  const totals = new Map<string, number>();
  for (const e of expenses) {
    if (!isExpense(e)) continue;
    totals.set(e.categoryId, (totals.get(e.categoryId) ?? 0) + toMinorUnits(e.amount));
  }
  let bestId: string | null = null;
  let bestAmount = 0;
  for (const [id, amount] of totals) {
    if (amount > bestAmount) {
      bestId = id;
      bestAmount = amount;
    }
  }
  if (!bestId || bestAmount <= 0) return null;
  const name = categoryNames instanceof Map ? categoryNames.get(bestId) : categoryNames[bestId];
  return name?.trim() ? name : null;
}

/**
 * Amount and share of spending for the top expense category — the same pick as
 * [topExpenseCategoryName] (first category with the strictly highest total).
 */
export function topExpenseCategoryShare(
  expenses: Expense[],
): { categoryId: string; amount: number; share: number } | null {
  const totals = new Map<string, number>();
  let allMinor = 0;
  for (const e of expenses) {
    if (!isExpense(e)) continue;
    const minor = toMinorUnits(e.amount);
    allMinor += minor;
    totals.set(e.categoryId, (totals.get(e.categoryId) ?? 0) + minor);
  }
  let bestId: string | null = null;
  let bestAmount = 0;
  for (const [id, amount] of totals.entries()) {
    if (amount > bestAmount) {
      bestAmount = amount;
      bestId = id;
    }
  }
  if (!bestId || bestAmount <= 0 || allMinor <= 0) return null;
  return { categoryId: bestId, amount: fromMinorUnits(bestAmount), share: bestAmount / allMinor };
}

export function groupByCategory(expenses: Expense[], type: Expense['transactionType']): Map<string, number> {
  const map = new Map<string, number>();
  for (const e of expenses) {
    if (e.transactionType !== type) continue;
    map.set(e.categoryId, (map.get(e.categoryId) ?? 0) + toMinorUnits(e.amount));
  }
  for (const [key, value] of map) {
    map.set(key, fromMinorUnits(value));
  }
  return map;
}

export function computeDayTotals(expenses: Expense[]): Record<string, { income: number; expense: number }> {
  const minorTotals = new Map<string, { income: number; expense: number }>();
  for (const e of expenses) {
    // A transfer contributes to neither total, so it must not create a day bucket by
    // itself. Android's computeDayTotals skips transfers before bucketing; this function
    // used to initialise the entry first, leaving a `{0, 0}` day that Android did not
    // have (the documented day-header divergence, pinned by financial-parity.json).
    if (isTransfer(e)) continue;
    const label = dayKey(e.dateMillis);
    let bucket = minorTotals.get(label);
    if (!bucket) {
      bucket = { income: 0, expense: 0 };
      minorTotals.set(label, bucket);
    }
    if (isIncome(e)) bucket.income += toMinorUnits(e.amount);
    if (isExpense(e)) bucket.expense += toMinorUnits(e.amount);
  }
  const result: Record<string, { income: number; expense: number }> = {};
  for (const [label, bucket] of minorTotals) {
    result[label] = {
      income: fromMinorUnits(bucket.income),
      expense: fromMinorUnits(bucket.expense),
    };
  }
  return result;
}

function monthBucketStart(millis: number): number {
  const d = new Date(millis);
  return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
}

function dayBucketStart(millis: number): number {
  const d = new Date(millis);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/**
 * Same bucketing as Android WealthTrend.computeCashFlowTrend: month periods get
 * one zero-filled bucket per calendar day; all-time gets one bucket per month
 * that has data. Transfers are excluded from both series.
 */
export function computeCashFlowTrend(expenses: Expense[], periodKey = 'all_time'): CashFlowPoint[] {
  const billable = expenses.filter((e) => !isTransfer(e));
  if (billable.length === 0) return [];
  const tag = localeTag(getLocale());
  const range = analyticsDateRangeMillis(periodKey === 'all_time' ? 'all_time' : periodKey);

  let buckets: { start: number; label: string }[];
  let keyFor: (millis: number) => number;

  if (range === null) {
    const monthFmt = new Intl.DateTimeFormat(tag, { month: 'short', year: '2-digit' });
    keyFor = monthBucketStart;
    buckets = [...new Set(billable.map((e) => monthBucketStart(e.dateMillis)))]
      .sort((a, b) => a - b)
      .map((start) => ({ start, label: monthFmt.format(new Date(start)) }));
  } else {
    const dayFmt = new Intl.DateTimeFormat(tag, { month: 'short', day: 'numeric' });
    keyFor = dayBucketStart;
    buckets = [];
    const cursor = new Date(range[0]);
    const end = dayBucketStart(range[1] - 1);
    while (cursor.getTime() <= end) {
      buckets.push({ start: cursor.getTime(), label: dayFmt.format(cursor) });
      cursor.setDate(cursor.getDate() + 1);
    }
  }

  const byBucket = new Map<number, { income: number; expense: number }>();
  for (const e of billable) {
    const key = keyFor(e.dateMillis);
    const entry = byBucket.get(key) ?? { income: 0, expense: 0 };
    if (isIncome(e)) entry.income += toMinorUnits(e.amount);
    if (isExpense(e)) entry.expense += toMinorUnits(e.amount);
    byBucket.set(key, entry);
  }

  return buckets.map(({ start, label }) => {
    const entry = byBucket.get(start);
    return {
      label,
      income: fromMinorUnits(entry?.income ?? 0),
      expense: fromMinorUnits(entry?.expense ?? 0),
    };
  });
}

export function computePeriodComparison(
  currentExpenses: number,
  currentIncome: number,
  priorExpenses: number,
  priorIncome: number,
  hasPriorData: boolean,
): PeriodComparison {
  if (!hasPriorData) {
    return {
      hasPriorData: false,
      priorExpenses: 0,
      priorIncome: 0,
      expenseDelta: 0,
      expensePercentageDelta: null,
      incomeDelta: 0,
      incomePercentageDelta: null,
      netDelta: 0,
    };
  }

  const currentExpMinor = toMinorUnits(currentExpenses);
  const priorExpMinor = toMinorUnits(priorExpenses);
  const currentIncMinor = toMinorUnits(currentIncome);
  const priorIncMinor = toMinorUnits(priorIncome);

  const expenseDelta = fromMinorUnits(currentExpMinor - priorExpMinor);
  const incomeDelta = fromMinorUnits(currentIncMinor - priorIncMinor);
  const currentNetMinor = currentIncMinor - currentExpMinor;
  const priorNetMinor = priorIncMinor - priorExpMinor;
  const netDelta = fromMinorUnits(currentNetMinor - priorNetMinor);

  const expensePercentageDelta =
    priorExpMinor > 0
      ? Math.round(((currentExpMinor - priorExpMinor) / priorExpMinor) * 1000) / 10
      : null;

  const incomePercentageDelta =
    priorIncMinor > 0
      ? Math.round(((currentIncMinor - priorIncMinor) / priorIncMinor) * 1000) / 10
      : null;

  return {
    hasPriorData: true,
    priorExpenses: fromMinorUnits(priorExpMinor),
    priorIncome: fromMinorUnits(priorIncMinor),
    expenseDelta,
    expensePercentageDelta,
    incomeDelta,
    incomePercentageDelta,
    netDelta,
  };
}

/**
 * @param currentExpenses spending that has already happened (in an active month: dated today or earlier)
 * @param scheduledExpenses spending dated after today in an active month. It is added to the
 *   projection once rather than extrapolated, and ignored for past and future months.
 * @param fixedExpenses the part of [currentExpenses] that is a recurring bill (`isFixedCost`).
 *   In an active month it is counted once, and only the rest sets the daily average that is
 *   projected over the month: rent paid on the 1st no longer reads as rent every day.
 */
export function computeSpendingPace(
  currentExpenses: number,
  rangeMillis: [number, number] | null,
  nowMillis = Date.now(),
  monthlyBudget: number | null = null,
  scheduledExpenses = 0,
  fixedExpenses = 0,
): SpendingPace | null {
  if (!rangeMillis) return null;
  const [start, end] = rangeMillis;
  const daysInMonth = Math.round((end - start) / 86_400_000);
  if (daysInMonth <= 0) return null;

  let daysElapsed: number;
  let dailyAverage: number;
  let projectedMinor: number;

  const currentExpMinor = toMinorUnits(currentExpenses);
  if (!Number.isFinite(currentExpenses) || !Number.isSafeInteger(currentExpMinor)) return null;
  // Never more than what was spent: the fixed part is a subset of currentExpenses.
  const fixedMinor = Math.min(Math.max(toMinorUnits(fixedExpenses), 0), Math.max(currentExpMinor, 0));
  let countedFixedMinor = 0;

  if (nowMillis >= end) {
    // Past month: entire month elapsed
    daysElapsed = daysInMonth;
    dailyAverage = fromMinorUnits(Math.round(currentExpMinor / daysInMonth));
    projectedMinor = currentExpMinor;
  } else if (nowMillis < start) {
    // Future month
    daysElapsed = 0;
    dailyAverage = 0;
    projectedMinor = 0;
  } else {
    // Active current month
    const d = new Date(nowMillis);
    const dayOfMonth = d.getDate();
    daysElapsed = Math.min(Math.max(dayOfMonth, 1), daysInMonth);
    const variableMinor = currentExpMinor - fixedMinor;
    dailyAverage = fromMinorUnits(Math.round(variableMinor / daysElapsed));
    countedFixedMinor = fixedMinor;
    // Scale quotient and remainder separately to keep the remainder exact even on a large ledger.
    const wholeDayMinor = Math.trunc(variableMinor / daysElapsed);
    const projectedVariableMinor = wholeDayMinor * daysInMonth +
      Math.round((variableMinor % daysElapsed) * daysInMonth / daysElapsed);
    const scheduledMinor = toMinorUnits(scheduledExpenses);
    if (!Number.isFinite(scheduledExpenses) || !Number.isSafeInteger(scheduledMinor)) return null;
    projectedMinor = projectedVariableMinor + fixedMinor + Math.max(0, scheduledMinor);
  }

  const projectedTotal = fromMinorUnits(projectedMinor);
  if (!Number.isSafeInteger(projectedMinor) || toMinorUnits(projectedTotal) !== projectedMinor) return null;
  const budget = monthlyBudget !== null && Number.isFinite(monthlyBudget) &&
    monthlyBudget > 0 && Number.isSafeInteger(toMinorUnits(monthlyBudget)) ? monthlyBudget : null;
  let projectedOverBudget: number | null = null;
  if (budget !== null) {
    const budgetMinor = toMinorUnits(budget);
    if (projectedMinor > budgetMinor) {
      projectedOverBudget = fromMinorUnits(projectedMinor - budgetMinor);
    }
  }

  return {
    daysElapsed,
    daysInMonth,
    periodComplete: nowMillis >= end,
    dailyAverage,
    projectedTotal,
    budget,
    projectedOverBudget,
    actualExpenses: currentExpenses,
    actualOverBudget: budget !== null && currentExpMinor > toMinorUnits(budget),
    fixedExpenses: fromMinorUnits(countedFixedMinor),
  };
}

/**
 * Whether [expense] is a recurring bill for the spending pace: an expense with the same
 * category and amount (to the cent) as an enabled monthly or yearly expense template.
 *
 * Rows a template generates always match it, and so does the same bill logged by hand
 * (rent entered before its template existed). Daily and weekly templates are left out on
 * purpose: they recur within the month, so extrapolating them is already right.
 * Mirrors Android `isFixedCost`.
 */
export function isFixedCost(expense: Expense, templates: readonly RecurringTemplate[]): boolean {
  if (!isExpense(expense)) return false;
  const minor = toMinorUnits(expense.amount);
  return templates.some(
    (t) =>
      t.enabled &&
      t.transactionType === 'expense' &&
      (t.frequency === 'monthly' || t.frequency === 'yearly') &&
      t.categoryId === expense.categoryId &&
      toMinorUnits(t.amount) === minor,
  );
}

/** Upper bound per template: a monthly or yearly bill is due at most a few times in a month. */
const MAX_PENDING_PER_TEMPLATE = 31;

/**
 * Recurring bills due from `nowMillis` to the end of the month that have not been recorded
 * yet, for the spending pace. Only enabled monthly and yearly expense templates count (the
 * same ones `isFixedCost` counts once); daily and weekly ones are already in the daily
 * average. "Today" and the dates are each template's local days. An occurrence belongs to
 * the month its generated row will land in: the row is stamped at the start of its day in
 * the template's zone (`occurrenceMillis`), so that instant is compared with the range.
 *
 * Bills are matched to the month's rows by category and amount, the way `isFixedCost`
 * matches them, and by count rather than by date: a bill paid by hand a few days before or
 * after its due date still covers it. For each category and amount, the month's
 * occurrences are those already generated (before the template's cursor, `nextIndex`),
 * those overdue (the next sync generates them) and those still due. Rows cover the
 * generated and overdue ones first; any rows left over cover bills still due, and only
 * the rest are added. `expenses` must be the month's rows.
 * Returns the total in currency units. Mirrors Android `pendingRecurringBills`.
 */
export function pendingRecurringBills(
  templates: readonly RecurringTemplate[],
  expenses: readonly Expense[],
  nowMillis: number,
  rangeStartMillis: number,
  rangeEndMillis: number,
): number {
  type Bills = { amountMinor: number; recordedOrOverdue: number; due: number };
  const byKey = new Map<string, Bills>();
  const keyOf = (categoryId: string, amountMinor: number) => JSON.stringify([categoryId, amountMinor]);
  for (const t of templates) {
    if (!t.enabled || t.transactionType !== 'expense' || !Number.isInteger(t.nextIndex)) continue;
    if (t.frequency !== 'monthly' && t.frequency !== 'yearly') continue;
    const today = localDateAt(nowMillis, t.timeZone);
    const inRange = (date: string) => {
      const millis = occurrenceMillis(date, t.timeZone);
      return millis >= rangeStartMillis && millis < rangeEndMillis;
    };
    const amountMinor = toMinorUnits(t.amount);
    const key = keyOf(t.categoryId, amountMinor);
    const bills = byKey.get(key) ?? { amountMinor, recordedOrOverdue: 0, due: 0 };
    // Generated this month: walk back from the cursor until the month starts.
    for (let index = t.nextIndex - 1, n = 0; index >= 0 && n < MAX_PENDING_PER_TEMPLATE; index--, n++) {
      const date = occurrenceDate(t, index);
      if (date === null || occurrenceMillis(date, t.timeZone) < rangeStartMillis) break;
      if (inRange(date)) bills.recordedOrOverdue++;
    }
    // Not generated yet: overdue ones the next sync records, then the ones still due.
    for (let index = t.nextIndex, n = 0; n < MAX_PENDING_PER_TEMPLATE; index++, n++) {
      const date = occurrenceDate(t, index);
      if (date === null || occurrenceMillis(date, t.timeZone) >= rangeEndMillis) break;
      if (!inRange(date)) continue;
      if (date < today) bills.recordedOrOverdue++;
      else bills.due++;
    }
    byKey.set(key, bills);
  }
  const rows = new Map<string, number>();
  for (const e of expenses) {
    if (!isExpense(e)) continue;
    const key = keyOf(e.categoryId, toMinorUnits(e.amount));
    if (byKey.has(key)) rows.set(key, (rows.get(key) ?? 0) + 1);
  }
  let totalMinor = 0;
  for (const [key, bills] of byKey) {
    const paidEarly = Math.min(bills.due, Math.max(0, (rows.get(key) ?? 0) - bills.recordedOrOverdue));
    totalMinor += (bills.due - paidEarly) * bills.amountMinor;
  }
  return fromMinorUnits(totalMinor);
}

export function computeCategoryMovers(
  currentExpensesMap: Map<string, number>,
  priorExpensesMap: Map<string, number>,
  categories: Category[],
  maxMovers = 3,
): CategoryMover[] {
  const categoryById = new Map(categories.map((c) => [c.id, c]));
  const allCategoryIds = new Set([
    ...currentExpensesMap.keys(),
    ...priorExpensesMap.keys(),
  ]);

  const movers: CategoryMover[] = [];

  for (const catId of allCategoryIds) {
    const current = currentExpensesMap.get(catId) ?? 0;
    const prior = priorExpensesMap.get(catId) ?? 0;
    const currentMinor = toMinorUnits(current);
    const priorMinor = toMinorUnits(prior);
    const deltaMinor = currentMinor - priorMinor;
    if (deltaMinor === 0) continue;

    const delta = fromMinorUnits(deltaMinor);
    const percentageDelta =
      priorMinor > 0
        ? Math.round(((currentMinor - priorMinor) / priorMinor) * 1000) / 10
        : null;

    const cat = categoryById.get(catId);
    movers.push({
      categoryId: catId,
      categoryName: cat?.name ?? '?',
      iconName: cat?.iconName ?? 'help',
      colorInt: cat?.colorInt ?? 0xff7eb0e8,
      currentAmount: current,
      priorAmount: prior,
      delta,
      percentageDelta,
    });
  }

  // Largest absolute shift first
  movers.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  return movers.slice(0, maxMovers);
}

/**
 * The month-scoped Insights cards: comparison, spending pace and category movers.
 *
 * While [rangeMillis] contains [nowMillis] (the month is in progress), rows dated after
 * today are scheduled rather than spent: the comparison and movers use only rows up to
 * today (`priorExpenses` is already cut to the same days), and the pace card extrapolates
 * those and then adds the scheduled spending once. Recurring bills among them ([templates],
 * see `isFixedCost`) are counted once too instead of being extrapolated, and so are monthly
 * and yearly bills still due this month that have no row yet (`pendingRecurringBills`). Movers are empty without prior data,
 * where every category would otherwise read "€0.00 → X" under "first recorded month".
 */
export function computePeriodInsights(
  expenses: Expense[],
  priorExpenses: Expense[],
  categories: Category[],
  rangeMillis: [number, number],
  monthlyBudget: number | null,
  nowMillis = Date.now(),
  templates: readonly RecurringTemplate[] = [],
): { comparison: PeriodComparison; pace: SpendingPace | null; categoryMovers: CategoryMover[] } {
  const inProgress = nowMillis >= rangeMillis[0] && nowMillis < rangeMillis[1];
  const { toDate, scheduled } = inProgress
    ? splitScheduled(expenses, startOfTomorrowMillis(nowMillis))
    : { toDate: expenses, scheduled: [] as Expense[] };
  const current = computeTotals(toDate);
  const prior = computeTotals(priorExpenses);
  const hasPriorData = hasComparableData(priorExpenses);

  return {
    comparison: computePeriodComparison(
      current.totalExpenses,
      current.totalIncome,
      prior.totalExpenses,
      prior.totalIncome,
      hasPriorData,
    ),
    pace: computeSpendingPace(
      current.totalExpenses,
      rangeMillis,
      nowMillis,
      monthlyBudget,
      // Bills dated after today count once: rows logged ahead and bills not recorded yet.
      fromMinorUnits(
        toMinorUnits(computeTotals(scheduled).totalExpenses) +
          (inProgress ? toMinorUnits(pendingRecurringBills(templates, expenses, nowMillis, rangeMillis[0], rangeMillis[1])) : 0),
      ),
      computeTotals(toDate.filter((e) => isFixedCost(e, templates))).totalExpenses,
    ),
    categoryMovers: hasPriorData
      ? computeCategoryMovers(
          groupByCategory(toDate, 'expense'),
          groupByCategory(priorExpenses, 'expense'),
          categories,
          3,
        )
      : [],
  };
}

export function computeAllTimeAverages(expenses: Expense[]): AllTimeAverages | null {
  const billable = expenses.filter((e) => !isTransfer(e));
  if (billable.length === 0) return null;

  const months = new Set<number>();
  let totalExpensesMinor = 0;
  let totalIncomeMinor = 0;

  for (const e of billable) {
    months.add(monthBucketStart(e.dateMillis));
    const minor = toMinorUnits(e.amount);
    if (isExpense(e)) totalExpensesMinor += minor;
    else if (isIncome(e)) totalIncomeMinor += minor;
  }

  const monthsCount = Math.max(months.size, 1);
  const avgExp = fromMinorUnits(Math.round(totalExpensesMinor / monthsCount));
  const avgInc = fromMinorUnits(Math.round(totalIncomeMinor / monthsCount));
  const avgNet = fromMinorUnits(
    Math.round((totalIncomeMinor - totalExpensesMinor) / monthsCount),
  );

  return {
    monthsCount,
    averageMonthlyExpenses: avgExp,
    averageMonthlyIncome: avgInc,
    averageMonthlyNet: avgNet,
  };
}

/**
 * Escape a CSV field, neutralizing spreadsheet formula triggers
 * (=, +, -, @, tab, CR) so a malicious note can't execute when the
 * file is opened in Excel/Sheets. Mirrors Android ExportUtils.
 */
export function csvEscapeField(value: string): string {
  const safe = /^(?:[=+\-@\t\r\n]|[ \t]+[=+\-@])/.test(value) ? `'${value}` : value;
  // \r must quote as well as \n: a lone CR inside a note ends the record for most
  // parsers, so an unquoted one splits a row in half. Browsers normalise textarea
  // newlines to \n, but a note synced from Android can carry a bare CR, and this
  // escaper is the security boundary for the export — Android already checks it.
  if (!/[",\n\r]/.test(safe)) return safe;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function formatCsvAmount(amount: number): string {
  return fromMinorUnits(toMinorUnits(amount)).toFixed(2);
}

/** Same columns and local-time formatting as Android ExportUtils ("yyyy-MM-dd,HH:mm").
 * Date/time are the device's local calendar (no timezone offset column) — deliberate
 * parity with month bucketing in the app (AUS-025). */
export function exportCsv(expenses: Expense[], categories: Category[], unknownLabel: string): string {
  const catMap = new Map(categories.map((c) => [c.id, c]));
  const header = 'date,time,type,category,note,amount';
  const pad = (n: number) => String(n).padStart(2, '0');
  const rows = expenses.map((e) => {
    const d = new Date(e.dateMillis);
    const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const cat = catMap.get(e.categoryId)?.name ?? unknownLabel;
    // Two decimals, not String(amount): JS renders 5 as "5" while Kotlin's
    // Double.toString() renders it "5.0", and Kotlin switches to "1.0E9" at scale
    // where JS does not. The same expense therefore exported differently depending
    // on which client produced the file, breaking diffs and re-imports. Amounts are
    // bounded below 1e9 by the rules, so toFixed never reaches exponential form.
    return [date, time, e.transactionType, cat, e.note, formatCsvAmount(e.amount)]
      .map(csvEscapeField)
      .join(',');
  });
  return [header, ...rows].join('\n');
}
