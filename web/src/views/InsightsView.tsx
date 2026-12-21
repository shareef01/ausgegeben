import { AllTimeHistoryStatus } from '@/components/AllTimeHistoryStatus';
import { CategoryBudgetInsights } from '@/components/CategoryBudgets';
import { useMemo } from 'react';
import { EmptyState, LoadingListSkeleton, PageTitle, maskAmount } from '@/components/ui';
import { segmentColor } from '@/theme/chartPalette';
import { CashFlowChart, CashFlowLegend } from '@/components/CashFlowChart';
import { AnalyticsPeriodPicker } from '@/components/PeriodSelector';
import { useInsightsViewModel } from '@/viewmodels/useInsightsViewModel';
import { usePreferencesStore } from '@/services/preferencesStore';
import { pluralKey, useTranslation } from '@/i18n';
import { formatAmount } from '@/utils/currency';
import { fromMinorUnits, toMinorUnits } from '@/utils/money';
import { totalsDisclosure } from '@/utils/insightsTotals';
import type {
  Category,
  PeriodComparison,
  SpendingPace,
  CategoryMover,
  AllTimeAverages,
} from '@/models/types';
import { useHaptics } from '@/hooks/useHaptics';
import { IconInsights } from '@/components/Icons';
import { useCssProps } from '@/utils/cssVars';
import { useThemeRevision } from '@/hooks/useThemeRevision';

export function InsightsView({
  onAdd,
  onManageBudgets,
  onDrillDownCategory,
}: {
  onAdd?: () => void;
  onManageBudgets?: () => void;
  onDrillDownCategory?: (categoryId: string, periodKey: string, typeFilter?: 'expense' | 'income' | 'transfer') => void;
}) {
  const { t } = useTranslation();
  const currency = usePreferencesStore((s) => s.currency);
  const { uiState, historyStatus, categories, budgetExpenses, budgetIncomplete, periodIncomplete, showCategoryBudgets, budgetCutoffMillis, actualExpense, upcomingExpense, upcomingIncome, periodOptions, setAnalyticsPeriod, reload } = useInsightsViewModel();
  const haptics = useHaptics();
  const hasData =
    uiState.totalExpenses > 0 ||
    uiState.totalIncome > 0 ||
    uiState.totalTransfers > 0 ||
    (uiState.pace?.pendingRecurring ?? 0) > 0;
  const loading = uiState.loading;

  const selectedOption = useMemo(
    () => periodOptions.find((o) => o.storageKey === uiState.periodKey) ?? periodOptions[0],
    [periodOptions, uiState.periodKey],
  );
  const selectedLabel = uiState.periodKey === 'all_time'
    ? t('periodAllTime')
    : selectedOption?.label ?? t('periodAllTime');

  return (
    <>
      <PageTitle text={t('screenInsights')} icon={IconInsights} />

      <div className="sidebar-layout">

        <aside className="sidebar-panel sidebar-panel--insights">
          <div className="widget-stack">
            <div className="insights-period-card card">
              <div className="insights-period-card__label">{t('analysisPeriod')}</div>
              <AnalyticsPeriodPicker
                options={periodOptions}
                selectedKey={uiState.periodKey}
                selectedLabel={selectedLabel}
                onSelected={(o) => {
                  haptics.light();
                  setAnalyticsPeriod(o.storageKey);
                }}
              />
            </div>

            <AllTimeHistoryStatus status={historyStatus} refresh={() => void reload()} />
            {!loading && periodIncomplete ? (
              <p className="data-truncated-notice" role="status">{t('insightsCacheIncomplete')}</p>
            ) : null}
            {uiState.dataTruncated ? (
              <p className="data-truncated-notice" role="status">{t('dataTruncatedNotice')}</p>
            ) : null}
            {!loading && hasData ? (
              <InsightsStatGrid
                income={uiState.totalIncome}
                expense={uiState.totalExpenses}
                actualExpense={actualExpense}
                upcomingExpense={upcomingExpense}
                upcomingIncome={upcomingIncome}
                currency={currency}
              />
            ) : null}
          </div>
        </aside>

        <div className="content-col">
          {loading ? (
            <LoadingListSkeleton rows={8} />
          ) : !hasData && uiState.loadError ? (
            <EmptyState
              title={t('errorLoadFailed')}
              subtitle={t('errorLoadFailedHint')}
              action={
                <button type="button" className="btn btn-primary" onClick={() => void reload(true)}>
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
                    onClick={() => void reload(true)}
                  >
                    {t('actionRetry')}
                  </button>
                </div>
              ) : null}
              {!hasData ? (
            <>
            {!periodIncomplete && (!historyStatus || historyStatus.verified) && (
              <EmptyState
                title={t('billsEmptyTitle')}
                subtitle={t('billsEmptySubtitle')}
                action={
                  onAdd ? (
                    <button type="button" className="btn btn-primary" onClick={onAdd}>
                      {t('navAdd')}
                    </button>
                  ) : undefined
                }
              />
            )}
            {/* Budgets are set per month and still mean something with no transactions in the
                period (nothing spent yet), so the card is not part of what "no data" hides. */}
            {showCategoryBudgets ? (
              <CategoryBudgetInsights
                categories={categories}
                expenses={budgetExpenses}
                incomplete={budgetIncomplete}
                onManage={onManageBudgets}
                cutoffMillis={budgetCutoffMillis}
              />
            ) : null}
            </>
          ) : (
            <div className="insights-main">
              {uiState.pace || uiState.comparison ? (
                <div className="insights-metrics-grid">
                  {uiState.pace ? <SpendingPaceCard pace={uiState.pace} currency={currency} /> : null}
                  {uiState.comparison ? (
                    <PeriodComparisonCard comparison={uiState.comparison} currency={currency} toDate={uiState.comparisonToDate ?? false} />
                  ) : null}
                </div>
              ) : null}

              {uiState.categoryMovers && uiState.categoryMovers.length > 0 ? (
                <CategoryMoversCard
                  movers={uiState.categoryMovers}
                  currency={currency}
                  toDate={uiState.comparisonToDate ?? false}
                  onSelectCategory={onDrillDownCategory ? (categoryId) => onDrillDownCategory(categoryId, uiState.periodKey, 'expense') : undefined}
                />
              ) : null}

              <div className="insights-breakdown">
                {uiState.expensesByCategory.size > 0 ? (
                  <CategoryCard
                    title={t('filterExpense')}
                    map={uiState.expensesByCategory}
                    categories={categories}
                    currency={currency}
                    accent="var(--color-expense-text)"
                    onSelectCategory={onDrillDownCategory ? (categoryId) => onDrillDownCategory(categoryId, uiState.periodKey, 'expense') : undefined}
                  />
                ) : null}
                {uiState.incomeByCategory.size > 0 ? (
                  <CategoryCard
                    title={t('filterIncome')}
                    map={uiState.incomeByCategory}
                    categories={categories}
                    currency={currency}
                    accent="var(--color-income-text)"
                    onSelectCategory={onDrillDownCategory ? (categoryId) => onDrillDownCategory(categoryId, uiState.periodKey, 'income') : undefined}
                  />
                ) : null}
                {uiState.transfersByCategory.size > 0 ? (
                  <CategoryCard
                    title={t('filterTransfer')}
                    map={uiState.transfersByCategory}
                    categories={categories}
                    currency={currency}
                    accent="var(--color-transfer-text, var(--color-outline))"
                    onSelectCategory={onDrillDownCategory ? (categoryId) => onDrillDownCategory(categoryId, uiState.periodKey, 'transfer') : undefined}
                  />
                ) : null}
              </div>

              {uiState.cashFlowTrend.length > 0 ? (
                <CashFlowCard trend={uiState.cashFlowTrend} currency={currency} />
              ) : null}

              {/* Budget performance is the last step of the narrative the brief asks for
                  (overview -> change -> drivers -> distribution -> trend -> budget), and it was
                  the first and largest card on the screen — showing "no budgets configured" in
                  the most valuable position while the distributions sat below the fold. */}
              {showCategoryBudgets ? (
                <CategoryBudgetInsights
                  categories={categories}
                  expenses={budgetExpenses}
                  incomplete={budgetIncomplete}
                  onManage={onManageBudgets}
                  cutoffMillis={budgetCutoffMillis}
                />
              ) : null}

              {/* "Additional detail" closes the narrative: all-time averages are context, not the
                  headline, so they no longer interrupt the period story. */}
              {uiState.allTimeAverages ? (
                <AllTimeAveragesCard averages={uiState.allTimeAverages} currency={currency} />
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

function InsightsStatGrid({
  income,
  expense,
  actualExpense,
  upcomingExpense,
  upcomingIncome,
  currency,
}: {
  income: number;
  expense: number;
  actualExpense: number;
  upcomingExpense: number;
  upcomingIncome: number;
  currency: string;
}) {
  const { t, locale } = useTranslation();
  const privacyMode = usePreferencesStore((s) => s.privacyMode);
  const fmt = (value: number) => maskAmount(formatAmount(value, currency, true, locale), privacyMode);
  const incomeMinor = toMinorUnits(income);
  const expenseMinor = toMinorUnits(expense);
  const netMinor = incomeMinor - expenseMinor;
  const net = fromMinorUnits(netMinor);
  const netTone = netMinor >= 0 ? 'net-positive' : 'net-negative';
  const savingsRate = incomeMinor > 0 ? netMinor / incomeMinor : null;
  // The expense total is "anticipated" only when a future-dated expense is counted; the net
  // is anticipated when either side contributes one.
  const disclosure = totalsDisclosure(upcomingExpense, upcomingIncome);
  const hasUpcoming = disclosure.expenseIsAnticipated;
  // One size for all three totals, set by the longest (see .insights-summary-dock__value).
  const dockRef = useCssProps<HTMLDivElement>({
    '--group-money-chars': Math.max(...[expense, income, net].map((v) => fmt(v).length), 4),
  });

  return (
    <div ref={dockRef} className="insights-summary-dock card" role="group" aria-label={t('screenInsights')}>
      <div className="insights-summary-dock__row insights-summary-dock__row--expense">
        <div className="insights-summary-dock__copy">
          <div className="insights-summary-dock__label">
            {t(hasUpcoming ? 'insightsAnticipated' : 'summarySpent')}
          </div>
          {hasUpcoming ? (
            <div className="insights-summary-dock__detail">
              {t('categoryBudgetSpentToDate')}: {fmt(actualExpense)} · {t('categoryBudgetUpcoming')}: {fmt(upcomingExpense)}
            </div>
          ) : null}
        </div>
        <div className="insights-summary-dock__value">{fmt(expense)}</div>
      </div>
      <div className="insights-summary-dock__row insights-summary-dock__row--income">
        <div className="insights-summary-dock__label">{t('summaryEarned')}</div>
        <div className="insights-summary-dock__value">{fmt(income)}</div>
      </div>
      <div className={`insights-summary-dock__row insights-summary-dock__row--${netTone}`}>
        <div className="insights-summary-dock__copy">
          <div className="insights-summary-dock__label">{t(disclosure.netIsAnticipated ? 'insightsAnticipatedNet' : 'billsNet')}</div>
          {savingsRate !== null ? (
            <div className="insights-summary-dock__detail">
              {t('insightsSavingsRate')}: {new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }).format(savingsRate)}
            </div>
          ) : null}
        </div>
        <div className="insights-summary-dock__value">{fmt(net)}</div>
      </div>
    </div>
  );
}

interface CategoryCardProps {
  title: string;
  map: Map<string, number>;
  categories: Category[];
  currency: string;
  accent: string;
  onSelectCategory?: (categoryId: string) => void;
}

const TOP_CATEGORY_COUNT = 6;

export function CategoryCard({ title, map, categories, currency, accent, onSelectCategory }: CategoryCardProps) {
  const { t, locale } = useTranslation();
  const privacyMode = usePreferencesStore((s) => s.privacyMode);
  const fmt = (value: number) => maskAmount(formatAmount(value, currency, true, locale), privacyMode);
  // segmentColor() and the "other" swatch resolve against the live palette.
  const themeRevision = useThemeRevision();
  const entries = useMemo(() => [...map.entries()].sort((a, b) => b[1] - a[1]), [map]);
  const total = useMemo(
    () => fromMinorUnits(entries.reduce((s, [, v]) => s + toMinorUnits(v), 0)),
    [entries],
  );

  // Keep small categories in the total when the display groups them under "other".
  const displayEntries = useMemo(() => {
    const top = entries.slice(0, TOP_CATEGORY_COUNT);
    const restTotal = fromMinorUnits(
      entries.slice(TOP_CATEGORY_COUNT).reduce((s, [, v]) => s + toMinorUnits(v), 0),
    );
    const rows: { key: string; name: string; value: number; color: string; clickable: boolean }[] = top.map(([catId, value], i) => {
      const cat = categories.find((c) => c.id === catId);
      return {
        key: catId,
        name: cat?.name ?? t('recordUnknownCategory'),
        value,
        color: cat ? segmentColor(cat.colorInt, i) : segmentColor(0xff7eb0e8, i),
        clickable: Boolean(onSelectCategory),
      };
    });
    if (restTotal > 0) {
      rows.push({
        key: '__other__',
        name: t('categoryOther'),
        value: restTotal,
        color:
          getComputedStyle(document.documentElement)
            .getPropertyValue('--color-on-surface-variant')
            .trim() || '#8B8B96',
        clickable: false,
      });
    }
    return rows;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- themeRevision invalidates resolved colours
  }, [entries, categories, t, themeRevision, onSelectCategory]);

  if (total <= 0) return null;
  const percentFormat = new Intl.NumberFormat(locale, { style: 'percent' });

  return (
    <div className="insights-category-card card">
      <AccentTitle accent={accent}>{title}</AccentTitle>
      <p className="insights-category-card__total">{fmt(total)}</p>
      <ul className="insights-category-card__list" aria-label={title}>
        {displayEntries.map(({ key, name, value, color, clickable }) => {
          const share = value / total;
          const percent = percentFormat.format(share);
          const rowContent = (
            <>
              <AccentDot color={color} />
              <span className="insights-category-card__name">{name}</span>
              <span className="insights-category-card__amount tabular-nums">{fmt(value)}</span>
              <span className="insights-category-card__pct tabular-nums">{percent}</span>
              {displayEntries.length > 1 ? <CategoryShareBar share={share} color={color} /> : null}
            </>
          );
          return (
            <li key={key} className="insights-category-card__item">
              {clickable && onSelectCategory ? (
                <button
                  type="button"
                  className="insights-category-card__row insights-category-card__row--interactive"
                  onClick={() => onSelectCategory(key)}
                  title={t('insightsFilterByCategory', { category: name })}
                >
                  {rowContent}
                </button>
              ) : (
                <div className="insights-category-card__row">{rowContent}</div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function CategoryShareBar({ share, color }: { share: number; color: string }) {
  const fillRef = useCssProps<HTMLSpanElement>({ width: `${share * 100}%`, backgroundColor: color });
  return (
    <span className="insights-category-card__bar" aria-hidden>
      <span ref={fillRef} className="insights-category-card__bar-fill" />
    </span>
  );
}

function AccentTitle({ accent, children }: { accent: string; children: string }) {
  const ref = useCssProps<HTMLHeadingElement>({ '--card-accent': accent });
  return (
    <h2 ref={ref} className="insights-category-card__title">
      {children}
    </h2>
  );
}

function AccentDot({ color }: { color: string }) {
  const ref = useCssProps<HTMLSpanElement>({ '--dot-color': color });
  return <span ref={ref} className="insights-category-card__dot" aria-hidden />;
}

function CashFlowCard({ trend, currency }: { trend: { label: string; income: number; expense: number }[]; currency: string }) {
  const { t, locale } = useTranslation();
  const privacyMode = usePreferencesStore((s) => s.privacyMode);
  const totalIncome = useMemo(
    () => fromMinorUnits(trend.reduce((s, p) => s + toMinorUnits(p.income), 0)),
    [trend],
  );
  const totalExpense = useMemo(
    () => fromMinorUnits(trend.reduce((s, p) => s + toMinorUnits(p.expense), 0)),
    [trend],
  );

  return (
    <div className="insights-cashflow-card card">
      <div className="insights-cashflow-card__header">
        <div>
          <div className="insights-cashflow-card__label">{t('billsCashFlow')}</div>
          <div className="insights-cashflow-card__subtitle tabular-nums">
            {t('billsCashFlowSubtitle', {
              income: maskAmount(formatAmount(totalIncome, currency, true, locale), privacyMode),
              expense: maskAmount(formatAmount(totalExpense, currency, true, locale), privacyMode),
            })}
          </div>
        </div>
        <CashFlowLegend />
      </div>
      <CashFlowChart trend={trend} currency={currency} />
    </div>
  );
}

function SpendingPaceCard({ pace, currency }: { pace: SpendingPace; currency: string }) {
  const { t, locale } = useTranslation();
  const privacyMode = usePreferencesStore((s) => s.privacyMode);
  const fmt = (value: number) => maskAmount(formatAmount(value, currency, true, locale), privacyMode);
  const pct = Math.min(Math.round((pace.daysElapsed / pace.daysInMonth) * 100), 100);
  const isOverBudget = pace.projectedOverBudget !== null && pace.projectedOverBudget > 0;
  // Approved warning rule: only an actual overspend is red; a projection over budget
  // while actual spending is still within it is amber.
  const alertClass = pace.actualOverBudget ? 'insights-badge--alert' : 'insights-badge--warning';

  return (
    <div className="insights-metric-card card">
      <div className="insights-metric-card__header">
        <span className="insights-metric-card__title">{t('insightsPaceTitle')}</span>
        {pace.periodComplete ? (
          <span className="insights-badge insights-badge--neutral">{t('insightsMonthCompleted')}</span>
        ) : isOverBudget ? (
          <span className={`insights-badge ${alertClass}`}>
            {t('insightsProjectedOverBudget', { amount: fmt(pace.projectedOverBudget!) })}
          </span>
        ) : pace.budget && pace.daysElapsed > 0 && !pace.actualOverBudget ? (
          <span className="insights-badge insights-badge--success">{t('insightsOnTrackBudget')}</span>
        ) : (
          <span className="insights-badge insights-badge--neutral">
            {t('insightsDaysElapsed', { day: String(pace.daysElapsed), total: String(pace.daysInMonth) })}
          </span>
        )}
      </div>

      <div className="insights-metric-card__grid">
        <div className="insights-metric-card__stat">
          <span className="insights-metric-card__stat-label">{t('insightsDailyAverage')}</span>
          <span className="insights-metric-card__stat-val">{fmt(pace.dailyAverage)}</span>
        </div>
        <div className="insights-metric-card__stat">
          <span className="insights-metric-card__stat-label">{t('insightsProjectedTotal')}</span>
          <span className="insights-metric-card__stat-val insights-metric-card__stat-val--accent">
            {fmt(pace.projectedTotal)}
          </span>
        </div>
      </div>

      {!pace.periodComplete && pace.fixedExpenses > 0 ? (
        <p className="insights-metric-card__footnote tabular-nums">{t('insightsPaceFixedNote', { amount: fmt(pace.fixedExpenses) })}</p>
      ) : null}

      {(pace.overdueRecurring ?? 0) > 0 ? (
        <p className="insights-metric-card__footnote tabular-nums">{t('insightsPaceOverdueNote', { amount: fmt(pace.overdueRecurring!) })}</p>
      ) : null}
      {pace.inferredRecurringPayment ? (
        <p className="insights-metric-card__footnote">{t('insightsPaceMatchNote')}</p>
      ) : null}

      <div className="insights-metric-card__progress">
        <div
          className="insights-metric-card__bar"
          role="progressbar"
          aria-valuenow={pct}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={t('insightsDaysElapsed', { day: String(pace.daysElapsed), total: String(pace.daysInMonth) })}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

function PeriodComparisonCard({ comparison, currency, toDate }: { comparison: PeriodComparison; currency: string; toDate: boolean }) {
  const { t, locale } = useTranslation();
  const privacyMode = usePreferencesStore((s) => s.privacyMode);
  const fmt = (value: number) => maskAmount(formatAmount(value, currency, true, locale), privacyMode);
  const title = t(toDate ? 'insightsComparisonTitleToDate' : 'insightsComparisonTitle');

  if (!comparison.hasPriorData) {
    return (
      <div className="insights-metric-card card">
        <div className="insights-metric-card__header">
          <span className="insights-metric-card__title">{title}</span>
          <span className="insights-badge insights-badge--neutral">{t('insightsNoPriorPeriod')}</span>
        </div>
        <p className="insights-metric-card__hint">{t('insightsNoPriorPeriodHint')}</p>
      </div>
    );
  }

  const expDelta = comparison.expenseDelta;
  const isExpLess = expDelta < 0;
  const isExpMore = expDelta > 0;
  const expTone = isExpLess ? 'success' : isExpMore ? 'alert' : 'neutral';
  const expSign = isExpMore ? '+' : isExpLess ? '−' : '';
  const pctFmt = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const expPctStr =
    comparison.expensePercentageDelta != null
      ? ` (${comparison.expensePercentageDelta > 0 ? '+' : ''}${pctFmt.format(comparison.expensePercentageDelta)}%)`
      : '';

  const netDelta = comparison.netDelta;
  const netTone = netDelta >= 0 ? 'success' : 'alert';

  return (
    <div className="insights-metric-card card">
      <div className="insights-metric-card__header">
        <span className="insights-metric-card__title">{title}</span>
        <span className={`insights-badge insights-badge--${expTone}`}>
          {isExpLess
            ? t('insightsFavorableLess')
            : isExpMore
            ? t('insightsUnfavorableMore')
            : t('chartTotal')}
          {expPctStr}
        </span>
      </div>

      <div className="insights-metric-card__grid">
        <div className="insights-metric-card__stat">
          <span className="insights-metric-card__stat-label">{t('summarySpent')}</span>
          <span className={`insights-metric-card__stat-val insights-metric-card__stat-val--${expTone}`}>
            {privacyMode ? fmt(0) : `${expSign}${fmt(Math.abs(expDelta))}`}
          </span>
        </div>

        <div className="insights-metric-card__stat">
          <span className="insights-metric-card__stat-label">{t('billsNet')}</span>
          <span className={`insights-metric-card__stat-val insights-metric-card__stat-val--${netTone}`}>
            {privacyMode ? fmt(0) : `${netDelta >= 0 ? '+' : '−'}${fmt(Math.abs(netDelta))}`}
          </span>
        </div>
      </div>

      <div className="insights-metric-card__footnote">
        {netDelta >= 0
          ? t('insightsNetImprovement', { amount: fmt(Math.abs(netDelta)) })
          : t('insightsNetDecline', { amount: fmt(Math.abs(netDelta)) })}
      </div>
    </div>
  );
}

function CategoryMoversCard({
  movers,
  currency,
  toDate,
  onSelectCategory,
}: {
  movers: CategoryMover[];
  currency: string;
  toDate: boolean;
  onSelectCategory?: (categoryId: string) => void;
}) {
  const { t, locale } = useTranslation();
  const privacyMode = usePreferencesStore((s) => s.privacyMode);
  const fmt = (value: number) => maskAmount(formatAmount(value, currency, true, locale), privacyMode);
  const pctFmt = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  // Re-render on palette changes: segmentColor() below reads the live theme.
  useThemeRevision();

  if (movers.length === 0) return null;

  return (
    <div className="insights-movers-card card">
      <div className="insights-movers-card__header">
        <div>
          <span className="insights-movers-card__title">{t('insightsMoversTitle')}</span>
          <span className="insights-movers-card__subtitle">{t(toDate ? 'insightsMoversSubtitleToDate' : 'insightsMoversSubtitle')}</span>
        </div>
      </div>
      <ul className="insights-movers-card__list">
        {movers.map((m) => {
          const isDecrease = m.delta < 0;
          const tone = isDecrease ? 'success' : 'alert';
          const sign = m.delta > 0 ? '+' : '−';
          const pctStr =
            m.percentageDelta != null
              ? ` (${m.percentageDelta > 0 ? '+' : ''}${pctFmt.format(m.percentageDelta)}%)`
              : '';
          const body = (
            <>
              <span
                className="insights-category-card__dot"
                style={{ '--dot-color': segmentColor(m.colorInt, 0) } as React.CSSProperties}
                aria-hidden
              />
              <span className="insights-movers-card__name">{m.categoryName}</span>
              <span className="insights-movers-card__shift tabular-nums">
                {fmt(m.priorAmount)} → {fmt(m.currentAmount)}
              </span>
              <span className={`insights-badge insights-badge--${tone} tabular-nums`}>
                {privacyMode ? fmt(0) : `${sign}${fmt(Math.abs(m.delta))}${pctStr}`}
              </span>
            </>
          );

          return (
            <li key={m.categoryId} className="insights-movers-card__item">
              {onSelectCategory ? (
                <button
                  type="button"
                  className="insights-movers-card__row insights-movers-card__row--interactive"
                  onClick={() => onSelectCategory(m.categoryId)}
                  title={t('insightsFilterByCategory', { category: m.categoryName })}
                >
                  {body}
                </button>
              ) : (
                <div className="insights-movers-card__row">{body}</div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function AllTimeAveragesCard({ averages, currency }: { averages: AllTimeAverages; currency: string }) {
  const { t, locale } = useTranslation();
  const privacyMode = usePreferencesStore((s) => s.privacyMode);
  const fmt = (value: number) => maskAmount(formatAmount(value, currency, true, locale), privacyMode);

  return (
    <div className="insights-averages-card card">
      <div className="insights-averages-card__header">
        <span className="insights-averages-card__title">{t('insightsAllTimeAveragesTitle')}</span>
        <span className="insights-badge insights-badge--neutral">
          {t(pluralKey(averages.monthsCount, 'insightsAcrossMonthsOne', 'insightsAcrossMonths'), {
            count: String(averages.monthsCount),
          })}
        </span>
      </div>
      <div className="insights-averages-card__grid">
        <div className="insights-metric-card__stat">
          <span className="insights-metric-card__stat-label">{t('insightsAvgMonthlyExpenses')}</span>
          <span className="insights-metric-card__stat-val">{fmt(averages.averageMonthlyExpenses)}</span>
        </div>
        <div className="insights-metric-card__stat">
          <span className="insights-metric-card__stat-label">{t('insightsAvgMonthlyIncome')}</span>
          <span className="insights-metric-card__stat-val">{fmt(averages.averageMonthlyIncome)}</span>
        </div>
        <div className="insights-metric-card__stat">
          <span className="insights-metric-card__stat-label">{t('insightsAvgMonthlyNet')}</span>
          <span
            className={`insights-metric-card__stat-val ${
              averages.averageMonthlyNet >= 0
                ? 'insights-metric-card__stat-val--success'
                : 'insights-metric-card__stat-val--alert'
            }`}
          >
            {fmt(averages.averageMonthlyNet)}
          </span>
        </div>
      </div>
    </div>
  );
}
