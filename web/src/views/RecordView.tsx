import { AllTimeHistoryStatus } from '@/components/AllTimeHistoryStatus';
import { useMemo, useState, useRef, useLayoutEffect, memo, useCallback, type CSSProperties } from 'react';
import { EmptyState, LoadingListSkeleton, PageTitle, CategoryIconTile, maskAmount } from '@/components/ui';
import { IconSearch, IconClose, IconArrowUp, IconArrowDown, IconTransfer, IconRecord, IconCheck } from '@/components/Icons';
import { CalendarClock, SlidersHorizontal } from 'lucide-react';
import { IosSegmentedControl } from '@/components/IosSegmentedControl';
import { FinanceSummaryCard } from '@/components/FinanceSummaryCard';
import { BudgetProgressBar } from '@/components/BudgetProgressBar';
import { recordPeriodOptions, PremiumPeriodSelector } from '@/components/PeriodSelector';
import { ActionRow } from '@/components/ActionRow';
import { useRecordViewModel } from '@/viewmodels/useRecordViewModel';
import { usePreferencesStore } from '@/services/preferencesStore';
import { useRecurringStore } from '@/services/recurringStore';
import { localeTag, pluralKey, useTranslation, type Locale } from '@/i18n';
import { groupRecordRows } from '@/utils/recordGrouping';
import type { Expense, Category, TransactionTypeFilter, TransactionSortOrder } from '@/models/types';
import { formatAmount, colorIntToHex } from '@/utils/currency';
import { topExpenseCategoryShare } from '@/utils/analytics';
import { localDayStartMillis, toDateInputValue } from '@/utils/periodUtils';
import { upcomingRecurringExpenses } from '@/utils/upcomingRecurring';
import { formatDueDate } from '@/components/recurringDraft';
import { useHaptics } from '@/hooks/useHaptics';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { useFitsViewport } from '@/hooks/useFitsViewport';

interface RecordViewProps {
  active?: boolean;
  onEdit: (id: string) => void;
  onAdd?: () => void;
}

/** Category chips shown before the list collapses behind a "+N more" chip. */
const CATEGORY_CHIPS_COLLAPSED = 8;
const RECORD_ROWS_PER_BATCH = 60;

export function RecordView({ onEdit, onAdd, active = true }: RecordViewProps) {
  const { t } = useTranslation();
  const currency = usePreferencesStore((s) => s.currency);
  const locale = usePreferencesStore((s) => s.locale);
  const privacyMode = usePreferencesStore((s) => s.privacyMode);
  const recurringRows = useRecurringStore((s) => s.rows);
  const {
    uiState,
    monthSpent,
    viewingCurrentMonth,
    today,
    setSearchQuery,
    setTypeFilter,
    setCategoryIdsFilter,
    toggleCategoryIdFilter,
    minAmountInput, maxAmountInput, setMinAmountInput, setMaxAmountInput, amountError,
    setSortOrder,
    resetFilters,
    setListPeriod,
    requestDelete,
    duplicateExpense,
    reload,
    historyStatus,
  } = useRecordViewModel(active);
  const haptics = useHaptics();
  const periodOptions = useMemo(() => recordPeriodOptions(locale, t), [locale, t]);
  const selectedPeriod = useMemo(
    () => periodOptions.find((o) => o.key === uiState.listPeriod) ?? periodOptions[0],
    [periodOptions, uiState.listPeriod],
  );
  const periodLabel = selectedPeriod.label;
  const [searchFocused, setSearchFocused] = useState(false);
  // Phones start with the advanced filter controls collapsed: period + search
  // stay at hand, while the type/category/amount/sort block no longer pushes
  // the transaction list more than a screen down. Desktop keeps them visible.
  const isDesktop = useMediaQuery('(min-width: 768px)');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const showAdvanced = isDesktop || advancedOpen;
  const handleMinAmountChange = setMinAmountInput;
  const handleMaxAmountChange = setMaxAmountInput;
  const clearFilters = resetFilters;

  const hasQuery = uiState.searchQuery.length > 0;
  const filtersActive = uiState.activeFilterCount > 0;

  const availableCategories = useMemo(() => {
    return uiState.categories.filter((cat) => {
      if (cat.id === '0') return false;
      if (uiState.typeFilter === 'all') return true;
      return cat.transactionType === uiState.typeFilter;
    });
  }, [uiState.categories, uiState.typeFilter]);

  // Long category lists collapse to the first few; selected ones always stay visible so the
  // current filter can be read and undone without expanding.
  const [showAllCategories, setShowAllCategories] = useState(false);
  // Collapsed at every width: in the three-column layout an expanded list made the filters
  // column taller than a 900px window, so it could no longer stay in view while the list scrolled.
  const collapsible = availableCategories.length > CATEGORY_CHIPS_COLLAPSED + 2;
  // ≥1440px both side columns stick beside the list, but only while they fit the window
  // (see useFitsViewport); otherwise they scroll with the page instead of inside themselves.
  const isWide = useMediaQuery('(min-width: 1440px)');
  const summaryRef = useRef<HTMLDivElement>(null);
  const filtersRef = useRef<HTMLDivElement>(null);
  const summaryFits = useFitsViewport(summaryRef, isWide);
  const filtersFits = useFitsViewport(filtersRef, isWide);
  const visibleCategories = useMemo(() => {
    if (showAllCategories || !collapsible) return availableCategories;
    return availableCategories.filter(
      (cat, i) => i < CATEGORY_CHIPS_COLLAPSED || uiState.categoryIdsFilter.includes(cat.id),
    );
  }, [availableCategories, showAllCategories, collapsible, uiState.categoryIdsFilter]);
  const hiddenCategoryCount = availableCategories.length - visibleCategories.length;

  const listKey = JSON.stringify([
    uiState.listPeriod, uiState.searchQuery, uiState.typeFilter, uiState.categoryIdsFilter,
    minAmountInput, maxAmountInput, uiState.sortOrder,
  ]);
  const [rowDisplay, setRowDisplay] = useState({ key: listKey, limit: RECORD_ROWS_PER_BATCH });
  if (rowDisplay.key !== listKey) setRowDisplay({ key: listKey, limit: RECORD_ROWS_PER_BATCH });
  const listRef = useRef<HTMLDivElement>(null);
  const nextRowToFocus = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (nextRowToFocus.current === null) return;
    listRef.current?.querySelectorAll<HTMLElement>('.action-row__content')[nextRowToFocus.current]?.focus();
    nextRowToFocus.current = null;
  }, [rowDisplay]);

  const totalRows = uiState.expenses.length;
  const visibleRows = Math.min(rowDisplay.limit, totalRows);
  const grouped = useMemo(
    () =>
      groupRecordRows({
        expenses: uiState.expenses.slice(0, visibleRows),
        sortOrder: uiState.sortOrder,
        dayTotalsByLabel: uiState.dayTotalsByLabel,
        locale,
        todayMillis: today,
      }),
    [uiState.expenses, uiState.dayTotalsByLabel, uiState.sortOrder, locale, today, visibleRows],
  );

  const catMap = useMemo(() => new Map(uiState.categories.map((c) => [c.id, c])), [uiState.categories]);
  // Match the selected reporting period shown in FinanceSummaryCard (not always current month).
  const topShare = useMemo(() => topExpenseCategoryShare(uiState.summaryExpenses), [uiState.summaryExpenses]);

  // Scheduled recurring bills due in the next 30 days (clearly distinguished from actuals).
  const upcomingScheduledBills = useMemo(() => {
    const todayIso = toDateInputValue(today);
    const horizonIso = toDateInputValue(localDayStartMillis(today, 30));
    const due = upcomingRecurringExpenses(recurringRows, todayIso, horizonIso);
    return { ...due, items: due.items.slice(0, 3) };
  }, [recurringRows, today]);

  const handleTopCategoryDrillDown = useCallback(() => {
    if (!topShare?.categoryId) return;
    haptics.light();
    setTypeFilter('expense');
    setCategoryIdsFilter([topShare.categoryId]);
  }, [topShare, haptics, setTypeFilter, setCategoryIdsFilter]);

  // SECURE: Prop stability for React.memo children
  const handleDelete = useCallback((id: string) => {
    haptics.heavy();
    void requestDelete(id);
  }, [requestDelete, haptics]);

  const handleEdit = useCallback((id: string) => {
      haptics.light();
      onEdit(id);
  }, [onEdit, haptics]);

  const handleDuplicate = useCallback((e: Expense) => {
      haptics.medium();
      void duplicateExpense(e);
  }, [duplicateExpense, haptics]);

  return (
    <>
      <PageTitle text={t('screenRecord')} icon={IconRecord} />

      <div className="sidebar-layout sidebar-layout--record">

        <aside className="sidebar-panel">
          <div ref={summaryRef} className="widget-stack" data-sticky={summaryFits || undefined}>
            {/* The month's top category rides inside the summary card: as a card of its own
                it pushed the transaction list another ~120px down on phones. */}
            <FinanceSummaryCard
              expenses={uiState.summaryExpenses}
              currency={currency}
              periodLabel={periodLabel}
              footnote={uiState.topExpenseCategoryName ? (
                <button
                  type="button"
                  className="record-most-spent record-most-spent--interactive"
                  onClick={handleTopCategoryDrillDown}
                  title={t('insightsFilterByCategory', { category: uiState.topExpenseCategoryName })}
                >
                  <span className="record-most-spent__name">
                    {t('recordMostSpentOn', { name: uiState.topExpenseCategoryName })}
                  </span>
                  {topShare ? (
                    <span className="record-most-spent__detail">
                      {t('recordMostSpentShare', {
                        amount: maskAmount(formatAmount(topShare.amount, currency, true, locale), privacyMode),
                        percent: new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 0 }).format(topShare.share),
                      })}
                    </span>
                  ) : null}
                </button>
              ) : null}
            />

            {uiState.monthlyBudget && viewingCurrentMonth ? (
              <BudgetProgressBar
                spent={monthSpent}
                budget={uiState.monthlyBudget}
                currency={currency}
                upcoming={uiState.monthUpcoming}
                incomplete={uiState.dataTruncated}
              />
            ) : null}

            {upcomingScheduledBills.count > 0 && viewingCurrentMonth ? (
              <section className="card upcoming-bills-card" aria-label={t('dashboardUpcomingBills')}>
                <div className="upcoming-bills-card__header">
                  <span className="upcoming-bills-card__title">
                    <CalendarClock width={15} height={15} aria-hidden />
                    {t('dashboardUpcomingBills')}
                  </span>
                  <span className="upcoming-bills-card__total tabular-nums">
                    {maskAmount(formatAmount(upcomingScheduledBills.total, currency, true, locale), privacyMode)}
                  </span>
                </div>
                <p className="upcoming-bills-card__sub">
                  {t(
                    pluralKey(upcomingScheduledBills.count, 'dashboardUpcomingSubtitleOne', 'dashboardUpcomingSubtitle', locale),
                    { count: upcomingScheduledBills.count },
                  )}
                </p>
                <ul className="upcoming-bills-card__list">
                  {upcomingScheduledBills.items.map((bill) => {
                    const cat = catMap.get(bill.categoryId);
                    return (
                      <li key={bill.key} className="upcoming-bills-card__row">
                        <span className="upcoming-bills-card__name">
                          {bill.note?.trim() || cat?.name || t('recordUnknownCategory')}
                        </span>
                        <span className="upcoming-bills-card__date tabular-nums">{formatDueDate(bill.date, localeTag(locale))}</span>
                        <span className="upcoming-bills-card__amount tabular-nums">
                          {maskAmount(formatAmount(bill.amount, currency, true, locale), privacyMode)}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ) : null}
          </div>

          <div ref={filtersRef} className="card record-filters" data-sticky={filtersFits || undefined}>
            {isDesktop || filtersActive ? (
            <div className="record-filters-header">
              <div className="record-filters-header__title">
                <span>{t('filterTitle')}</span>
                {uiState.activeFilterCount > 0 && (
                  <span className="record-filter-badge" aria-label={t('filterActiveCount', { count: uiState.activeFilterCount })}>
                    {uiState.activeFilterCount}
                  </span>
                )}
              </div>
              {uiState.activeFilterCount > 0 && (
                <button
                  type="button"
                  className="record-clear-btn"
                  onClick={clearFilters}
                  aria-label={t('recordClearFilters')}
                >
                  {t('recordClearFilters')}
                </button>
              )}
            </div>
            ) : null}

            <div className="record-filters__period-row">
              <PremiumPeriodSelector
                options={periodOptions}
                selected={selectedPeriod}
                labelFor={(o) => o.label}
                isSelected={(a, b) => a.key === b.key}
                onSelected={(o) => setListPeriod(o.key)}
              />
              {!isDesktop ? (
                <button
                  type="button"
                  className={`record-filters-toggle record-filters-toggle--icon${advancedOpen ? ' record-filters-toggle--open' : ''}`}
                  aria-expanded={advancedOpen}
                  aria-controls="record-advanced-filters"
                  aria-label={advancedOpen ? t('recordHideFilters') : t('recordShowFilters')}
                  title={advancedOpen ? t('recordHideFilters') : t('recordShowFilters')}
                  onClick={() => {
                    haptics.light();
                    setAdvancedOpen((open) => !open);
                  }}
                >
                  <SlidersHorizontal width={20} height={20} aria-hidden />
                </button>
              ) : null}
            </div>

            {isDesktop ? <hr className="record-filters__divider" /> : null}

            <div className={`record-search relative ${searchFocused ? 'record-search--focused' : ''}`}>
              <IconSearch
                className="record-search__icon"
                width={18} height={18} aria-hidden
              />
              <input
                id="record-search-input"
                className="record-search__input"
                type="search"
                placeholder={t('recordSearchPlaceholder')}
                aria-label={t('recordSearchPlaceholder')}
                value={uiState.searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onFocus={() => setSearchFocused(true)}
                onBlur={() => setSearchFocused(false)}
                autoComplete="off"
                spellCheck={false}
              />
              {hasQuery && (
                <button
                  type="button"
                  className="record-search__clear"
                  aria-label={t('recordSearchClear')}
                  onClick={() => setSearchQuery('')}
                >
                  <IconClose width={14} height={14} aria-hidden />
                </button>
              )}
            </div>

            {!showAdvanced && filtersActive ? (
              <div className="record-active-summary" role="region" aria-label={t('recordFilterSummary')}>
                {uiState.typeFilter !== 'all' ? (
                  <span className="record-active-summary__chip">{filterLabel(uiState.typeFilter, t)}</span>
                ) : null}
                {uiState.categoryIdsFilter.map((id) => (
                  <span key={id} className="record-active-summary__chip">
                    {catMap.get(id)?.name ?? t('recordUnknownCategory')}
                  </span>
                ))}
                {(minAmountInput.trim() || maxAmountInput.trim()) ? (
                  <span className="record-active-summary__chip tabular-nums">
                    {minAmountInput.trim() || '0'} – {maxAmountInput.trim() || '∞'}
                  </span>
                ) : null}
              </div>
            ) : null}

            {isDesktop ? <hr className="record-filters__divider" /> : null}

            <div
              id="record-advanced-filters"
              className="record-filters__advanced"
              hidden={!showAdvanced}
            >
              <IosSegmentedControl
                className="record-type-segmented w-full"
                aria-label={t('recordTypeFilter')}
                showLabels
                options={([
                  { value: 'all' as const, icon: <IconRecord width={16} height={16} aria-hidden /> },
                  { value: 'expense' as const, icon: <IconArrowDown width={16} height={16} strokeWidth={2.5} aria-hidden /> },
                  { value: 'income' as const, icon: <IconArrowUp width={16} height={16} strokeWidth={2.5} aria-hidden /> },
                  { value: 'transfer' as const, icon: <IconTransfer width={16} height={16} aria-hidden /> },
                ]).map((opt) => ({
                  ...opt,
                  label: filterLabel(opt.value, t),
                }))}
                value={uiState.typeFilter}
                onChange={setTypeFilter}
              />

              {(availableCategories.length > 0 || uiState.categoryIdsFilter.length > 0) && (
                <>
                  <hr className="record-filters__divider" />
                  <div className="record-category-header">
                    <span className="record-filter-label" id="record-category-label">
                      {t('filterCategories')}
                      {uiState.categoryIdsFilter.length > 0 ? (
                        <span className="record-category-header__count"> · {uiState.categoryIdsFilter.length}</span>
                      ) : null}
                    </span>
                    {uiState.categoryIdsFilter.length > 0 ? (
                      <button
                        type="button"
                        className="record-category-header__reset"
                        onClick={() => {
                          haptics.light();
                          setCategoryIdsFilter([]);
                        }}
                      >
                        {t('filterClearCategories')}
                      </button>
                    ) : null}
                  </div>
                  <div
                    className="record-category-filter"
                    role="group"
                    aria-labelledby="record-category-label"
                  >
                    {uiState.categoryIdsFilter.map((id) => {
                      if (availableCategories.some((cat) => cat.id === id)) return null;
                      const catName = uiState.categories.find((cat) => cat.id === id)?.name ?? t('recordUnknownCategory');
                      return (
                        <button
                          key={id}
                          type="button"
                          className="record-category-chip record-category-chip--active"
                          aria-pressed="true"
                          onClick={() => {
                            haptics.light();
                            toggleCategoryIdFilter(id);
                          }}
                        >
                          <IconCheck className="record-category-chip__check" width={14} height={14} aria-hidden />
                          <span className="record-category-chip__name">{catName}</span>
                        </button>
                      );
                    })}
                    {visibleCategories.map((cat) => {
                      const isSelected = uiState.categoryIdsFilter.includes(cat.id);
                      return (
                        <button
                          key={cat.id}
                          type="button"
                          className={`record-category-chip${isSelected ? ' record-category-chip--active' : ''}`}
                          style={{ '--chip-color': colorIntToHex(cat.colorInt) } as CSSProperties}
                          onClick={() => {
                            haptics.light();
                            toggleCategoryIdFilter(cat.id);
                          }}
                          aria-pressed={isSelected}
                        >
                          {isSelected ? (
                            <IconCheck className="record-category-chip__check" width={14} height={14} aria-hidden />
                          ) : (
                            <span className="record-category-chip__dot" aria-hidden="true" />
                          )}
                          <span className="record-category-chip__name">{cat.name}</span>
                        </button>
                      );
                    })}
                    {collapsible && (hiddenCategoryCount > 0 || showAllCategories) ? (
                      <button
                        type="button"
                        className="record-category-chip record-category-chip--more"
                        aria-expanded={showAllCategories}
                        onClick={() => setShowAllCategories((open) => !open)}
                      >
                        {showAllCategories
                          ? t('recordFewerCategories')
                          : t('recordMoreCategories', { count: String(hiddenCategoryCount) })}
                      </button>
                    ) : null}
                  </div>
                </>
              )}

              <hr className="record-filters__divider" />

              <div className="record-filter-section">
                <span className="record-filter-label">{t('filterAmountRange')}</span>
                <div className="record-amount-range">
                  <div className="record-amount-field">
                    <label htmlFor="record-min-amount" className="sr-only">{t('filterMinAmount')}</label>
                    <input
                      id="record-min-amount"
                      type="text"
                      inputMode="decimal"
                      aria-invalid={amountError}
                      aria-describedby={amountError ? 'record-amount-error' : undefined}
                      placeholder={t('filterMinAmountShort')}
                      className="record-amount-input"
                      value={minAmountInput}
                      onChange={(e) => handleMinAmountChange(e.target.value)}
                    />
                  </div>
                  <span className="record-amount-separator" aria-hidden="true">–</span>
                  <div className="record-amount-field">
                    <label htmlFor="record-max-amount" className="sr-only">{t('filterMaxAmount')}</label>
                    <input
                      id="record-max-amount"
                      type="text"
                      inputMode="decimal"
                      aria-invalid={amountError}
                      aria-describedby={amountError ? 'record-amount-error' : undefined}
                      placeholder={t('filterMaxAmountShort')}
                      className="record-amount-input"
                      value={maxAmountInput}
                      onChange={(e) => handleMaxAmountChange(e.target.value)}
                    />
                  </div>
                </div>
                {amountError && <p id="record-amount-error" className="record-filter-error" role="alert">{t('filterAmountError')}</p>}
              </div>

              <hr className="record-filters__divider" />

              <div className="record-filter-section">
                <label htmlFor="record-sort-select" className="record-filter-label">{t('filterSortBy')}</label>
              <select
                id="record-sort-select"
                className="record-sort-select"
                value={uiState.sortOrder}
                onChange={(e) => setSortOrder(e.target.value as TransactionSortOrder)}
                aria-label={t('filterSortBy')}
              >
                <option value="date_desc">{t('sortNewestFirst')}</option>
                <option value="date_asc">{t('sortOldestFirst')}</option>
                <option value="amount_desc">{t('sortHighestAmount')}</option>
                <option value="amount_asc">{t('sortLowestAmount')}</option>
              </select>
            </div>
              </div>
          </div>
        </aside>

        <div className="content-col">
          {uiState.loading ? (
            <LoadingListSkeleton rows={12} />
          ) : uiState.expenses.length === 0 && uiState.loadError ? (
            <EmptyState
              title={t('errorLoadFailed')}
              subtitle={t('errorLoadFailedHint')}
              action={
                <button type="button" className="btn btn-primary" onClick={() => void reload()}>
                  {t('actionRetry')}
                </button>
              }
            />
          ) : (
            <>
              {uiState.loadError ? (
                <div className="settings-sync-error" role="alert">
                  <p className="settings-sync-error__text">{t('errorLoadFailed')}</p>
                  <button
                    type="button"
                    className="settings-sync-error__retry"
                    onClick={() => void reload()}
                  >
                    {t('actionRetry')}
                  </button>
                </div>
              ) : null}
              <AllTimeHistoryStatus status={historyStatus} refresh={() => void reload()} />
              {uiState.dataTruncated && (!historyStatus || historyStatus.error) ? (
                <p className="data-truncated-notice" role="status">
                  {t('recordCacheIncomplete')}
                </p>
              ) : null}
              {/* UX-3: the period summary above is filter-independent; these day totals follow
               * the rows on screen. Say so while a filter is narrowing the list, so the two
               * numbers can never look like they disagree. */}
              {filtersActive && uiState.expenses.length > 0 ? (
                <p className="record-totals-note">{t('recordTotalsFiltered')}</p>
              ) : null}
              {uiState.expenses.length === 0 ? !uiState.dataTruncated && (
            filtersActive ? (
              <EmptyState
                title={t('recordNoMatchesTitle')}
                subtitle={t('recordNoMatchesSubtitle')}
                action={
                  <button type="button" className="btn btn-secondary" onClick={clearFilters}>
                    {t('recordClearFilters')}
                  </button>
                }
              />
            ) : (
              <EmptyState
                title={t('recordEmptyTitle')}
                subtitle={t('recordEmptySubtitle')}
                hint={t('recordEmptyHint')}
                action={
                  onAdd ? (
                    <button type="button" className="btn btn-primary" onClick={onAdd}>
                      {t('navAdd')}
                    </button>
                  ) : undefined
                }
              />
            )
          ) : (
            <div ref={listRef} className="transaction-list-bare txn-sections">
              {grouped.map(({ key, label, items, dayIncome, dayExpense, upcoming }) => (
                <section key={key} className="transaction-list-bare__section">
                  <div className={`txn-day-header transaction-list-bare__day${upcoming ? ' txn-day-header--upcoming' : ''}`}>
                    {/* The day label inherits the header's type from CSS (13px sentence case).
                        The old inline utilities forced 11px all-caps tracking, which the design
                        spec rules out for information the user must read. */}
                    <span className="txn-day-header__label">{label}</span>
                    {upcoming ? <span className="txn-day-header__badge">{t('recordUpcoming')}</span> : null}
                    {(dayIncome > 0 || dayExpense > 0) ? (
                      <span className="txn-day-header__totals" aria-label={privacyMode ? t('privacyModeHide') : `${t('filterIncome')} ${formatAmount(dayIncome, currency, true, locale)}, ${t('filterExpense')} ${formatAmount(dayExpense, currency, true, locale)}`}>
                        {dayIncome > 0 ? (
                          <span className="txn-day-header__total--income">
                            {privacyMode ? maskAmount('', true) : `+${formatAmount(dayIncome, currency, true, locale)}`}
                          </span>
                        ) : null}
                        {dayExpense > 0 ? (
                          <span className="txn-day-header__total--expense">
                            {privacyMode ? maskAmount('', true) : `−${formatAmount(dayExpense, currency, true, locale)}`}
                          </span>
                        ) : null}
                      </span>
                    ) : null}
                  </div>
                   <div className="transaction-list-bare__rows flex flex-col">
                  {items.map((expense) => (
                    <div key={expense.id} className="txn-row-wrap">
                      <ActionRow
                        onDelete={() => handleDelete(expense.id)}
                        onEdit={() => handleEdit(expense.id)}
                        onDuplicate={() => handleDuplicate(expense)}
                        rowLabel={recordRowMenuLabel(expense, catMap.get(expense.categoryId), currency, locale, t)}
                      >
                        <TransactionRow
                          expense={expense}
                          category={catMap.get(expense.categoryId)}
                          currency={currency}
                        />
                      </ActionRow>
                    </div>
                  ))}
                  </div>
                </section>
              ))}
              {visibleRows < totalRows ? (
                <div className="record-list-more">
                  <p>{t('recordRowsShown', { shown: String(visibleRows), total: String(totalRows) })}</p>
                  <button type="button" className="btn btn-secondary record-list-more__button" onClick={() => {
                    nextRowToFocus.current = visibleRows;
                    setRowDisplay({ key: listKey, limit: visibleRows + RECORD_ROWS_PER_BATCH });
                  }}>
                    {t('recordShowMoreRows')}
                  </button>
                </div>
              ) : null}
            </div>
          )}
            </>
          )}
        </div>
      </div>
    </>
  );
}

export const TransactionRow = memo(({ expense, category, currency }: {
  expense: Expense;
  category?: Category;
  currency: string;
}) => {
  const { t, locale } = useTranslation();
  const privacyMode = usePreferencesStore((s) => s.privacyMode);
  const isIncome = expense.transactionType === 'income';
  const isTransfer = expense.transactionType === 'transfer';

  const amountMod = isIncome
    ? 'transaction-row__amount--income'
    : isTransfer
      ? 'transaction-row__amount--transfer'
      : 'transaction-row__amount--expense';

  const note = expense.note?.trim();
  const categoryName = category?.name || t('recordUnknownCategory');

  return (
    <div className="transaction-row flex items-center gap-3 w-full min-w-0 py-3">
      <div className="transaction-row__icon relative shrink-0">
        {category ? (
          <CategoryIconTile iconName={category.iconName} color={colorIntToHex(category.colorInt)} size={40} />
        ) : (
          <span className="transaction-row__icon-fallback" aria-hidden>
            <span className="transaction-row__icon-fallback-dot" />
          </span>
        )}
        <span
          className={`transaction-row__type-badge ${
            isTransfer
              ? 'transaction-row__type-badge--transfer'
              : isIncome
                ? 'transaction-row__type-badge--income'
                : 'transaction-row__type-badge--expense'
          }`}
          aria-hidden
        >
          {isTransfer ? (
            <IconTransfer width={11} height={11} strokeWidth={2.5} />
          ) : isIncome ? (
            <IconArrowUp width={11} height={11} strokeWidth={2.75} />
          ) : (
            <IconArrowDown width={11} height={11} strokeWidth={2.75} />
          )}
        </span>
      </div>

      <div className="transaction-row__meta">
        <div className="transaction-row__title">
          {categoryName}
          {expense.hasPendingWrites ? (
            <span className="transaction-row__pending" title={t('queuedWritesPending')}>
              {t('recordPendingSync')}
            </span>
          ) : null}
        </div>
        {note && <div className="transaction-row__sub" title={note}>{note}</div>}
      </div>

      <div className={`transaction-row__amount ${amountMod}`}>
        {maskAmount(recordRowAmount(expense, currency, locale), privacyMode)}
      </div>
      <span className="sr-only">{filterLabel(expense.transactionType, t)}</span>
    </div>
  );
});

function recordRowAmount(expense: Expense, currency: string, locale?: Locale): string {
  const prefix = expense.amount === 0 ? '' : expense.transactionType === 'income' ? '+' : expense.transactionType === 'expense' ? '−' : '';
  return prefix + formatAmount(expense.amount, currency, true, locale);
}

function recordRowMenuLabel(
  expense: Expense,
  category: Category | undefined,
  currency: string,
  locale: Locale,
  t: (key: import('@/i18n').TranslationKey, params?: Record<string, string>) => string,
): string {
  const categoryName = category?.name || t('recordUnknownCategory');
  const note = expense.note?.trim() ?? '';
  const label = [categoryName, note, recordRowAmount(expense, currency, locale)].filter(Boolean).join(' ');
  return `${label}. ${filterLabel(expense.transactionType, t)}`;
}

function filterLabel(f: TransactionTypeFilter, t: (key: import('@/i18n').TranslationKey, params?: Record<string, string>) => string): string {
  switch (f) {
    case 'all': return t('filterAll');
    case 'expense': return t('filterExpense');
    case 'income': return t('filterIncome');
    case 'transfer': return t('filterTransfer');
  }
}
