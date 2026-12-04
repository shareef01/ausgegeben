import { formatAmount } from '@/utils/currency';
import { fromMinorUnits, toMinorUnits } from '@/utils/money';
import { useTranslation } from '@/i18n';
import { useCssProps } from '@/utils/cssVars';
import { usePreferencesStore } from '@/services/preferencesStore';
import { maskAmount } from '@/components/ui';

interface BudgetProgressBarProps {
  spent: number;
  budget: number;
  currency: string;
  /** Current-month expenses dated tomorrow or later; informational, never counted as spent. */
  upcoming?: number;
  incomplete?: boolean;
}

export function BudgetProgressBar({ spent, budget, currency, upcoming = 0, incomplete = false }: BudgetProgressBarProps) {
  const { t } = useTranslation();
  const locale = usePreferencesStore((s) => s.locale);
  const privacyMode = usePreferencesStore((s) => s.privacyMode);
  const fmt = (value: number) => maskAmount(formatAmount(value, currency, true, locale), privacyMode);
  const spentMinor = toMinorUnits(spent);
  const budgetMinor = toMinorUnits(budget);
  const upcomingMinor = toMinorUnits(upcoming);
  const anticipatedMinor = spentMinor + upcomingMinor;
  const ratio = budgetMinor > 0 ? Math.max(spentMinor / budgetMinor, 0) : 0;
  const overBudget = budgetMinor > 0 && spentMinor > budgetMinor;
  const projectedOver = !overBudget && budgetMinor > 0 && anticipatedMinor > budgetMinor;
  const reachedBudget = budgetMinor > 0 && spentMinor === budgetMinor;
  const nearLimit = ratio >= 0.8 && !overBudget && !projectedOver && !reachedBudget;
  const fillRef = useCssProps<HTMLDivElement>({
    '--bar-width': `${Math.min(ratio, 1) * 100}%`,
    '--bar-color': overBudget ? 'var(--color-expense-text)' : projectedOver ? 'var(--color-warning)' : 'var(--color-accent)',
  });

  if (budgetMinor <= 0) return null;
  const used = t('budgetUsed', { percent: new Intl.NumberFormat(locale, {
    style: 'percent',
    maximumFractionDigits: 1,
  }).format(ratio) });
  const status = overBudget
    ? t('budgetOverBy', { amount: fmt(fromMinorUnits(spentMinor - budgetMinor)) })
    : reachedBudget
      ? t('budgetReached')
      : t('budgetRemaining', { amount: fmt(fromMinorUnits(budgetMinor - spentMinor)) });
  const label = `${t('budgetMonthlyLabel')}: ${fmt(fromMinorUnits(spentMinor))} / ${fmt(fromMinorUnits(budgetMinor))}`;
  const projectedStatus = projectedOver
    ? t('budgetProjectedExceed', { amount: fmt(fromMinorUnits(anticipatedMinor - budgetMinor)) })
    : null;

  return (
    <div className="budget-bar px-1">
      <div className="budget-bar__labels">
        <span className="field__label">{t('budgetMonthlyLabel')}</span>
        <span className={`text-xs font-bold tabular-nums budget-bar__spent${overBudget ? ' budget-bar__spent--over' : ''}`}>
          {fmt(spent)} <span className="budget-bar__limit font-medium">/ {fmt(budget)}</span>
        </span>
      </div>
      <div
        className="budget-bar__track"
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.min(100, Math.round(ratio * 100))}
        aria-valuetext={used}
      >
        <div ref={fillRef} className="budget-bar__fill" />
      </div>
      <p className="budget-bar__status tabular-nums">
        <span>{used}</span>
        {incomplete && !overBudget ? null : <span className={overBudget ? 'budget-bar__spent--over' : undefined}>{status}</span>}
      </p>
      {incomplete || nearLimit ? (
        <p className="budget-bar__hint">{t(incomplete ? 'recordCacheIncomplete' : 'budgetNearLimit')}</p>
      ) : null}
      {projectedStatus && (
        <p className="budget-bar__projected tabular-nums" role="status">{projectedStatus}</p>
      )}
      {upcomingMinor > 0 ? (
        // F-05: the bar above stays actual-spend / budget. Future-dated rows and their
        // anticipated total are disclosed separately so "spent" cannot be misread.
        <p className="budget-bar__upcoming tabular-nums">
          {t('budgetUpcomingAnticipated', {
            upcoming: fmt(fromMinorUnits(upcomingMinor)),
            anticipated: fmt(fromMinorUnits(anticipatedMinor)),
          })}
        </p>
      ) : null}
    </div>
  );
}
