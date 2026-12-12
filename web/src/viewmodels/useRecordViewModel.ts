import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Category, Expense, RecordListPeriod, RecordUiState, TransactionTypeFilter, TransactionSortOrder } from '@/models/types';
import { expenseRepository, EmailNotVerifiedError } from '@/repositories/expenseRepository';
import { usePreferencesStore } from '@/services/preferencesStore';
import { useToastStore } from '@/services/toastStore';
import { getLocale, useTranslation, type Locale } from '@/i18n';
import { thisMonthRange, analyticsDateRangeMillis } from '@/utils/periodUtils';
import { computeDayTotals, rowsCountedToDate, startOfTomorrowMillis, topExpenseCategoryName } from '@/utils/analytics';
import { duplicateExpensePayload } from '@/utils/duplicateExpense';

import { fromMinorUnits, toMinorUnits } from '@/utils/money';
import { parseAmount } from '@/utils/currency';
import { useAuthStore } from '@/services/authStore';
import { useLocalDay } from '@/hooks/useLocalDay';
import { useRecordSessionStore } from '@/services/recordSessionStore';


export function parseRecordAmount(input: string, locale: Locale = getLocale()): number | null {
  const trimmed = input.trim();
  if (!trimmed || /[.,]$/.test(trimmed)) return null;
  const amount = parseAmount(trimmed, locale);
  return amount != null && amount >= 0 && Number.isSafeInteger(toMinorUnits(amount)) ? amount : null;
}

export function resolveCompatibleCategoryFilter(
  currentCategoryId: string | null,
  nextType: TransactionTypeFilter,
  categories: Category[],
): string | null {
  if (!currentCategoryId) return null;
  if (nextType === 'all') return currentCategoryId;
  const currentCat = categories.find((c) => c.id === currentCategoryId);
  return currentCat && currentCat.transactionType === nextType ? currentCategoryId : null;
}

export function resolveCompatibleCategoryFilters(
  currentCategoryIds: string[],
  nextType: TransactionTypeFilter,
  categories: Category[],
): string[] {
  if (!currentCategoryIds.length) return [];
  const catMap = new Map(categories.map((c) => [c.id, c]));
  if (nextType === 'all') {
    return currentCategoryIds.filter((id) => catMap.has(id));
  }
  return currentCategoryIds.filter((id) => {
    const cat = catMap.get(id);
    return cat && cat.transactionType === nextType;
  });
}

/**
 * The record list and its day totals, derived in one place (UX-3).
 *
 * The rows come from `filterRecordExpenses`; the totals are computed from **those same rows**, so
 * a day header can never disagree with the list beneath it. Exported and pure so the whole
 * pipeline — every filter, both sort directions, transfers, same-day rows, DST/midnight edges —
 * is covered by unit tests instead of by a screenshot.
 *
 * Callers that want the unfiltered period summary must keep using their own list: the summary is
 * a different contract ("how did the period go") from the list ("what do these rows add up to").
 */
export function buildRecordList(params: {
  expenses: Expense[];
  typeFilter: TransactionTypeFilter;
  categoryIdsFilter?: string[];
  searchQuery?: string;
  minAmount?: number | null;
  maxAmount?: number | null;
  sortOrder?: TransactionSortOrder;
  categories: Category[];
  locale?: Locale;
}): { expenses: Expense[]; dayTotalsByLabel: Record<string, [number, number]> } {
  const expenses = filterRecordExpenses(params);
  const totals = computeDayTotals(expenses);
  const dayTotalsByLabel: Record<string, [number, number]> = {};
  for (const [key, value] of Object.entries(totals)) {
    dayTotalsByLabel[key] = [
      Math.round(value.income * 100) / 100,
      Math.round(value.expense * 100) / 100,
    ];
  }
  return { expenses, dayTotalsByLabel };
}

export function filterRecordExpenses(params: {
  expenses: Expense[];
  typeFilter: TransactionTypeFilter;
  categoryIdFilter?: string | null;
  categoryIdsFilter?: string[];
  searchQuery?: string;
  minAmount?: number | null;
  maxAmount?: number | null;
  sortOrder?: import('@/models/types').TransactionSortOrder;
  categories: Category[];
  locale?: Locale;
}): Expense[] {
  const {
    expenses,
    typeFilter,
    categoryIdFilter,
    categoryIdsFilter,
    searchQuery = '',
    minAmount,
    maxAmount,
    sortOrder = 'date_desc',
    categories,
  } = params;
  for (const bound of [minAmount, maxAmount]) {
    if (bound != null && (!Number.isFinite(bound) || bound < 0 || !Number.isSafeInteger(toMinorUnits(bound)))) return [];
  }
  let list = expenses;

  // 1. Transaction Type Filter
  if (typeFilter !== 'all') {
    list = list.filter((e) => e.transactionType === typeFilter);
  }

  // 2. Category Filter (multi-select with single fallback)
  const selectedCats = categoryIdsFilter ?? (categoryIdFilter ? [categoryIdFilter] : []);
  if (selectedCats.length > 0) {
    const catSet = new Set(selectedCats);
    list = list.filter((e) => catSet.has(e.categoryId));
  }

  // 3. Amount Range (minor units to prevent float precision issues)
  const hasMin = minAmount != null && !isNaN(minAmount) && minAmount >= 0;
  const hasMax = maxAmount != null && !isNaN(maxAmount) && maxAmount >= 0;
  if (hasMin || hasMax) {
    const minMinor = hasMin ? toMinorUnits(minAmount) : null;
    const maxMinor = hasMax ? toMinorUnits(maxAmount) : null;

    if (minMinor != null && maxMinor != null && minMinor > maxMinor) {
      return []; // Invalid range: min > max produces empty result
    }

    list = list.filter((e) => {
      const eMinor = toMinorUnits(e.amount);
      if (minMinor != null && eMinor < minMinor) return false;
      if (maxMinor != null && eMinor > maxMinor) return false;
      return true;
    });
  }

  // 4. Text Search
  const sq = searchQuery.trim().toLowerCase();
  if (sq) {
    const catMap = new Map(categories.map((c) => [c.id, c]));
    list = list.filter((e) => {
      const cat = catMap.get(e.categoryId);
      return (
        e.note.toLowerCase().includes(sq) ||
        (cat?.name.toLowerCase().includes(sq) ?? false)
      );
    });
  }

  // 5. Deterministic Sorting with Tie-breaking (only when sortOrder is provided)
  if (sortOrder) {
    return [...list].sort((a, b) => {
      switch (sortOrder) {
        case 'date_asc': {
          if (a.dateMillis !== b.dateMillis) return a.dateMillis - b.dateMillis;
          return (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
        }
        case 'amount_desc': {
          const aMinor = toMinorUnits(a.amount);
          const bMinor = toMinorUnits(b.amount);
          if (bMinor !== aMinor) return bMinor - aMinor;
          if (b.dateMillis !== a.dateMillis) return b.dateMillis - a.dateMillis;
          return (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
        }
        case 'amount_asc': {
          const aMinor = toMinorUnits(a.amount);
          const bMinor = toMinorUnits(b.amount);
          if (aMinor !== bMinor) return aMinor - bMinor;
          if (b.dateMillis !== a.dateMillis) return b.dateMillis - a.dateMillis;
          return (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
        }
        case 'date_desc': {
          if (b.dateMillis !== a.dateMillis) return b.dateMillis - a.dateMillis;
          return (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
        }
      }
    });
  }

  return list;
}

export function useRecordViewModel() {
  const locale = usePreferencesStore((s) => s.locale);
  const monthlyBudget = usePreferencesStore((s) => s.monthlyBudget);
  const { t } = useTranslation();
  const showToast = useToastStore((s) => s.show);
  const [searchQuery, setSearchQuery] = useState('');
  const normalizedSearch = searchQuery.trim();
  const userId = useAuthStore(s => s.user?.uid);
  const owner = useRef(userId);
  const [reloadEpoch, setReloadEpoch] = useState(0);
  const [typeFilter, setTypeFilter] = useState<TransactionTypeFilter>('all');
  const [categoryIdsFilter, setCategoryIdsFilterState] = useState<string[]>([]);
  const [minAmountInput, setMinAmountInput] = useState('');
  const [maxAmountInput, setMaxAmountInput] = useState('');
  const minAmount = minAmountInput.trim() ? parseRecordAmount(minAmountInput, locale) : null;
  const maxAmount = maxAmountInput.trim() ? parseRecordAmount(maxAmountInput, locale) : null;
  const amountError = (!!minAmountInput.trim() && (minAmount == null || minAmount < 0))
    || (!!maxAmountInput.trim() && (maxAmount == null || maxAmount < 0))
    || (minAmount != null && maxAmount != null && toMinorUnits(minAmount) > toMinorUnits(maxAmount));
  const setMinAmount = (value: number | null) => setMinAmountInput(value == null ? '' : String(value));
  const setMaxAmount = (value: number | null) => setMaxAmountInput(value == null ? '' : String(value));
  const [sortOrder, setSortOrder] = useState<TransactionSortOrder>('date_desc');
  const [listPeriod, setListPeriod] = useState<RecordListPeriod>('this_month');

  const [categories, setCategories] = useState<Category[]>([]);
  /** Expenses for the active list period (scoped query — not unbounded). */
  const [periodExpenses, setPeriodExpenses] = useState<Expense[]>([]);
  /** Always current calendar month — for budget bar when list period differs. */
  const [monthBudgetExpenses, setMonthBudgetExpenses] = useState<Expense[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [dataTruncated, setDataTruncated] = useState(false);
  /** Ids hidden pending snackbar undo — Firestore delete runs only on dismiss/timeout. */
  const [softDeletedIds, setSoftDeletedIds] = useState<Set<string>>(() => new Set());
  const softDeletedIdsRef = useRef(softDeletedIds);
  softDeletedIdsRef.current = softDeletedIds;

  // "This month" is re-derived when the date changes, so a tab left open into a new month
  // lists the new month rather than the one it was opened in.
  const today = useLocalDay();
  const viewingCurrentMonth = useMemo(() => {
    const d = new Date(today);
    return listPeriod === 'this_month'
      || listPeriod === `month:${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  }, [listPeriod, today]);

  // Keyed by value: the list listener re-subscribes when this changes, and only "this month"
  // ever moves (once, at a month boundary).
  const listRangeKey = JSON.stringify(
    listPeriod === 'all_time' ? null : analyticsDateRangeMillis(listPeriod, today) ?? thisMonthRange(today),
  );
  const listRange = useMemo(() => JSON.parse(listRangeKey) as [number, number] | null, [listRangeKey]);
  // The monthly-budget bar always tracks the current calendar month, whatever period is listed.
  const currentMonthKey = JSON.stringify(thisMonthRange(today));
  const currentMonthRange = useMemo(() => JSON.parse(currentMonthKey) as [number, number], [currentMonthKey]);
  // Both of these queries already include the current month. Only a historical
  // period needs a separate listener for the budget.
  const budgetFromRecord = viewingCurrentMonth || listRange === null;

  // Declared before the effect below, which lists it as a dependency: a dependency array
  // is evaluated during render, so naming a const declared further down would throw.
  const resetFilters = useCallback(() => {
    setSearchQuery('');
    setTypeFilter('all');
    setCategoryIdsFilterState([]);
    setMinAmountInput('');
    setMaxAmountInput('');
    setSortOrder('date_desc');
  }, []);

  // Categories (small collection) + period-scoped expenses
  useEffect(() => {
    let alive = true;
    const switched = owner.current !== userId;
    owner.current = userId;
    setPeriodExpenses([]);
    setMonthBudgetExpenses([]);
    if (switched) { setCategories([]); resetFilters(); }
    if (switched) setSoftDeletedIds(new Set());
    setLoading(true);
    setLoadError(false);
    setDataTruncated(true);
    let catsReady = false;
    let listReady = false;
    let budgetReady = budgetFromRecord;
    let catsError = false;
    let listError = false;
    let budgetError = false;
    const syncLoadError = () => setLoadError(catsError || listError || budgetError);
    const tryReady = () => {
      if (catsReady && listReady && budgetReady) setLoading(false);
    };

    const unsubCats = expenseRepository.onCategoriesChanged((cats, error) => {
      if (!alive || useAuthStore.getState().user?.uid !== userId) return;
      if (error) {
        catsError = true;
      } else {
        catsError = false;
        setCategories(cats);
      }
      syncLoadError();
      catsReady = true;
      tryReady();
    });

    let unsubBudget = () => {};
    const unsubList = expenseRepository.onRecordExpenses(listRange?.[0] ?? null, listRange?.[1] ?? null, (exps, error, incomplete) => {
      if (!alive || useAuthStore.getState().user?.uid !== userId) return;
      listError = error;
      setPeriodExpenses(exps);
      setDataTruncated(incomplete);
      if (budgetFromRecord) {
        const [start, end] = currentMonthRange;
        setMonthBudgetExpenses(listRange === null
          ? exps.filter((expense) => expense.dateMillis >= start && expense.dateMillis < end)
          : exps);
      }
      syncLoadError();
      listReady = true;
      tryReady();
    });

    if (!budgetFromRecord) {
      const [start, end] = currentMonthRange;
      unsubBudget = expenseRepository.onExpensesInRange(start, end, (exps, error) => {
        if (!alive || useAuthStore.getState().user?.uid !== userId) return;
        if (!error) setMonthBudgetExpenses(exps);
        budgetError = !!error;
        syncLoadError();
        budgetReady = true;
        tryReady();
      });
    }

    return () => {
      alive = false;
      unsubCats();
      unsubList();
      unsubBudget();
    };
  }, [userId, listPeriod, listRange, currentMonthRange, budgetFromRecord, reloadEpoch, resetFilters]);

  useEffect(() => () => {
    if (useAuthStore.getState().user?.uid !== userId) {
      useToastStore.getState().dismiss({ skipDismissCallback: true });
    }
  }, [userId]);

  const reload = useCallback(async () => { setReloadEpoch(v => v + 1); }, []);

  // Budget bar and top category: the current month as it stands today. Rows dated later this
  // month are listed (with an "upcoming" header) but not counted until their day arrives.
  const monthExpenses = useMemo(
    () => rowsCountedToDate(monthBudgetExpenses.filter((e) => !softDeletedIds.has(e.id)), currentMonthRange, today),
    [monthBudgetExpenses, softDeletedIds, currentMonthRange, today],
  );

  const monthSpent = useMemo(
    () => {
      const minor = monthExpenses
        .filter((e) => e.transactionType === 'expense')
        .reduce((s, e) => s + toMinorUnits(e.amount), 0);
      return fromMinorUnits(minor);
    },
    [monthExpenses],
  );

  // F-05: current-month expenses dated tomorrow or later. Shown as a separate
  // "upcoming/anticipated" line; never added to monthSpent or the budget progress bar.
  const monthUpcoming = useMemo(() => {
    const cutoff = startOfTomorrowMillis(today);
    const minor = monthBudgetExpenses
      .filter((e) => !softDeletedIds.has(e.id) && e.transactionType === 'expense' && e.dateMillis >= cutoff)
      .reduce((sum, e) => sum + toMinorUnits(e.amount), 0);
    return fromMinorUnits(minor);
  }, [monthBudgetExpenses, softDeletedIds, today]);

  const summaryExpenses = useMemo(
    () => periodExpenses.filter((e) => !softDeletedIds.has(e.id)),
    [periodExpenses, softDeletedIds],
  );

  // The summary card's totals leave out rows that have not happened yet, like Insights; the
  // list below still shows them. `summaryExpenses` itself stays complete because it feeds the list.
  const summaryTotalsExpenses = useMemo(
    () => rowsCountedToDate(summaryExpenses, listRange, today),
    [summaryExpenses, listRange, today],
  );

  /**
   * The list and its day totals, derived together so they can never come from different inputs
   * (UX-3). Before this they were two independent memos: the rows were filtered, the totals were
   * not, and every day header disagreed with the rows under it as soon as a filter was active.
   *
   * The period summary card deliberately keeps the unfiltered `summaryExpenses`: "how did the
   * period go" is filter-independent, "what do these rows add up to" follows the rows, and
   * `RecordView` labels the difference while a filter is active.
   */
  const recordList = useMemo(
    () =>
      buildRecordList({
        expenses: amountError ? [] : summaryExpenses,
        typeFilter,
        categoryIdsFilter,
        searchQuery: normalizedSearch,
        minAmount,
        maxAmount,
        sortOrder,
        categories,
        locale,
      }),
    [amountError, summaryExpenses, typeFilter, categoryIdsFilter, normalizedSearch, minAmount, maxAmount, sortOrder, categories, locale],
  );

  const filteredExpenses = recordList.expenses;
  const dayTotalsByLabel = recordList.dayTotalsByLabel;

  const activeFilterCount = useMemo(() => {
    let count = 0;
    if (normalizedSearch.trim()) count++;
    if (typeFilter !== 'all') count++;
    if (categoryIdsFilter.length > 0) count++;
    if (minAmountInput.trim() || maxAmountInput.trim()) count++;
    if (sortOrder !== 'date_desc') count++;
    return count;
  }, [normalizedSearch, typeFilter, categoryIdsFilter, minAmountInput, maxAmountInput, sortOrder]);

  const topExpenseCategory = useMemo(() => {
    const names = new Map(categories.map((c) => [c.id, c.name]));
    return topExpenseCategoryName(summaryTotalsExpenses, names);
  }, [summaryTotalsExpenses, categories]);

  // Passively share recent expenses with AddTransactionView for recents & duplicate hints (0 extra reads).
  useEffect(() => {
    if (owner.current !== userId) return;
    useRecordSessionStore.getState().setRecentExpenses(summaryExpenses);
  }, [summaryExpenses, userId]);

  // Consume any drill-down filter queued from Insights (category click -> filtered Record view).
  const pendingDrillDown = useRecordSessionStore((s) => s.pendingDrillDown);
  useEffect(() => {
    if (!pendingDrillDown) return;
    const intent = useRecordSessionStore.getState().consumeDrillDown();
    if (!intent) return;
    if (intent.period) setListPeriod(intent.period);
    setSearchQuery('');
    setMinAmountInput('');
    setMaxAmountInput('');
    setSortOrder('date_desc');
    setTypeFilter(intent.typeFilter ?? 'all');
    setCategoryIdsFilterState(intent.categoryId ? [intent.categoryId] : []);
  }, [pendingDrillDown]);

  useEffect(() => {
    setCategoryIdsFilterState(ids => {
      const next = resolveCompatibleCategoryFilters(ids, typeFilter, categories);
      return next.length === ids.length ? ids : next;
    });
  }, [categories, typeFilter]);

  const handleSetTypeFilter = useCallback((nextType: TransactionTypeFilter) => {
    setTypeFilter(nextType);
    setCategoryIdsFilterState((currentCatIds) =>
      resolveCompatibleCategoryFilters(currentCatIds, nextType, categories),
    );
  }, [categories]);

  const setCategoryIdFilter = useCallback((id: string | null) => {
    setCategoryIdsFilterState(id ? [id] : []);
  }, []);

  const setCategoryIdsFilter = useCallback((ids: string[]) => {
    setCategoryIdsFilterState(ids);
  }, []);

  const toggleCategoryIdFilter = useCallback((id: string) => {
    setCategoryIdsFilterState((prev) =>
      prev.includes(id) ? prev.filter((c) => c !== id) : [...prev, id],
    );
  }, []);

  const uiState: RecordUiState = useMemo(() => ({
    expenses: owner.current === userId ? filteredExpenses : [],
    summaryExpenses: owner.current === userId ? summaryTotalsExpenses : [],
    categories: owner.current === userId ? categories : [],
    searchQuery,
    typeFilter,
    categoryIdFilter: categoryIdsFilter.length === 1 ? categoryIdsFilter[0] : null,
    categoryIdsFilter,
    minAmountFilter: minAmount,
    maxAmountFilter: maxAmount,
    sortOrder,
    activeFilterCount,
    listPeriod,
    topExpenseCategoryName: topExpenseCategory,
    monthlyBudget,
    monthExpenses: owner.current === userId ? monthExpenses : [],
    monthUpcoming: owner.current === userId ? monthUpcoming : 0,
    dayTotalsByLabel,
    loading: owner.current !== userId || loading,
    loadError,
    dataTruncated,
  }), [filteredExpenses, summaryTotalsExpenses, categories, searchQuery, typeFilter, categoryIdsFilter, minAmount, maxAmount, sortOrder, activeFilterCount, listPeriod, topExpenseCategory, monthlyBudget, monthExpenses, monthUpcoming, dayTotalsByLabel, loading, loadError, dataTruncated, userId]);

  const requestDelete = useCallback(async (id: string) => {
    const deletingUid = userId;
    if (!deletingUid || useAuthStore.getState().user?.uid !== deletingUid) return;
    if (!id || softDeletedIdsRef.current.has(id)) return;
    // Soft-hide immediately; commit to Firestore only if the toast is not undone.
    setSoftDeletedIds((prev) => new Set(prev).add(id));
    showToast(
      t('recordDeleted'),
      t('actionUndo'),
      () => {
        if (useAuthStore.getState().user?.uid !== deletingUid) return;
        setSoftDeletedIds((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      },
      () => {
        if (useAuthStore.getState().user?.uid !== deletingUid) return;
        void expenseRepository.deleteExpense(id, deletingUid).then((deleted) => {
          if (useAuthStore.getState().user?.uid !== deletingUid) return;
          setSoftDeletedIds((prev) => {
            const next = new Set(prev);
            next.delete(id);
            return next;
          });
          if (!deleted) {
            showToast(t('errorDeleteFailed'));
          }
        }).catch((err) => {
          if (useAuthStore.getState().user?.uid !== deletingUid) return;
          console.error('[useRecordViewModel] delete commit failed', err);
          setSoftDeletedIds((prev) => {
            const next = new Set(prev);
            next.delete(id);
            return next;
          });
          showToast(err instanceof EmailNotVerifiedError ? t('authVerifyRequired') : t('errorDeleteFailed'));
        });
      },
    );
  }, [userId, showToast, t]);

  const duplicateExpense = useCallback(async (expense: Expense) => {
    if (!userId || useAuthStore.getState().user?.uid !== userId) return;
    try {
      // Narrow payload, mirroring Android's expensePayload(): the source doc
      // may carry legacy fields that must never be written, and its
      // idempotencyKey belongs to the original insert — see
      // utils/duplicateExpense.ts.
      await expenseRepository.insertExpense({
        ...duplicateExpensePayload(expense),
        dateMillis: Date.now(),
      }, undefined, userId);
      if (useAuthStore.getState().user?.uid !== userId) return;
      showToast(t('recordDuplicated'));
    } catch (err) {
      if (useAuthStore.getState().user?.uid !== userId) return;
      console.error('[useRecordViewModel] duplicate failed', err);
      showToast(err instanceof EmailNotVerifiedError ? t('authVerifyRequired') : t('errorDuplicateFailed'));
    }
  }, [userId, showToast, t]);

  return {
    uiState,
    minAmountInput, maxAmountInput, setMinAmountInput, setMaxAmountInput, amountError,
    monthSpent,
    viewingCurrentMonth,
    today,
    setSearchQuery,
    setTypeFilter: handleSetTypeFilter,
    setCategoryIdFilter,
    setCategoryIdsFilter,
    toggleCategoryIdFilter,
    setMinAmount,
    setMaxAmount,
    setSortOrder,
    resetFilters,
    setListPeriod,
    requestDelete,
    duplicateExpense,
    reload,
  };
}
