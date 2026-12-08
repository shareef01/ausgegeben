import { useEffect, useMemo, useRef, useState } from 'react';
import { expenseRepository } from '@/repositories/expenseRepository';
import { categoryBudgetRepository, categoryBudgetProgress, budgetAllocation } from '@/services/categoryBudgets';
import { useCategoryBudgets } from '@/viewmodels/useCategoryBudgets';
import { useTranslation } from '@/i18n';
import { usePreferencesStore } from '@/services/preferencesStore';
import { CategoryIconTile, maskAmount } from '@/components/ui';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { formatAmount, formatAmountForInput, colorIntToHex } from '@/utils/currency';
import { parseRecordAmount } from '@/viewmodels/useRecordViewModel';
import type { Category, Expense } from '@/models/types';

export function CategoryBudgetManager() {
  const { t } = useTranslation();
  const { uid, rows, incomplete } = useCategoryBudgets();
  const currency = usePreferencesStore(s => s.currency), globalBudget = usePreferencesStore(s => s.monthlyBudget);
  const locale = usePreferencesStore(s => s.locale);
  const editorTrigger = useRef<HTMLButtonElement | null>(null);
  const [categories, setCategories] = useState<Category[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [amount, setAmount] = useState(''), [threshold, setThreshold] = useState('80'), [revision, setRevision] = useState<number | null>(null);
  const [touched, setTouched] = useState(false);
  const [error, setError] = useState(false), [saving, setSaving] = useState(false);
  const [confirmRemoval, setConfirmRemoval] = useState(false);
  useEffect(() => {
    let alive = true;
    setCategories([]); setSelected(null);
    const stop = expenseRepository.onCategoriesChanged(c => { if (alive) setCategories(c.filter(x => x.transactionType === 'expense' && !x.migrationState)); });
    return () => { alive = false; stop(); };
  }, [uid]);
  const categoryIds = useMemo(() => new Set(categories.map(c => c.id)), [categories]);
  useEffect(() => { if (selected && !categoryIds.has(selected)) setSelected(null); }, [categoryIds, selected]);
  const budgetsById = useMemo(() => new Map(rows.map(b => [b.categoryId, b])), [rows]);
  const eligibleBudgets = rows.filter(b => categoryIds.has(b.categoryId));
  const allocation = budgetAllocation(eligibleBudgets, globalBudget);
  const parsed = parseRecordAmount(amount, locale), percent = Number(threshold);
  const amountValid = parsed != null && parsed > 0 && parsed < 1e9;
  const thresholdValid = /^\d+$/.test(threshold) && percent >= 1 && percent <= 100;
  const valid = amountValid && thresholdValid;
  const showValidationError = !valid && (touched || amount.length > 0);
  const showAmountError = !amountValid && (touched || amount.length > 0);
  const showThresholdError = !thresholdValid && touched;
  const save = async (remove = false) => {
    if (!uid || !selected || saving || (!remove && !valid)) return;
    setSaving(true); setError(false);
    try {
      await categoryBudgetRepository.save(uid, remove ? null : { categoryId: selected, monthlyLimit: parsed!, warningThresholdPercent: percent, updatedAt: Date.now() }, selected, revision);
      setSelected(null); editorTrigger.current?.focus();
    } catch { setError(true); } finally { setSaving(false); }
  };
  return <section id="settings-category-budgets" className="card settings-budget-edit category-budgets" aria-label={t('categoryBudgetTitle')}>
    <h2>{t('categoryBudgetTitle')}</h2><p>{t('categoryBudgetRepeat')}</p>
    <p>{t('categoryBudgetAllocated')}: {formatAmount(allocation.total, currency)}{allocation.unallocated != null ? ` · ${t('categoryBudgetUnallocated')}: ${formatAmount(allocation.unallocated, currency)}` : ''}</p>
    {allocation.overAllocated > 0 && <p role="status">{t('categoryBudgetAbove')}: {formatAmount(allocation.overAllocated, currency)}</p>}
    {incomplete && <p role="status">{t('categoryBudgetIncomplete')}</p>}
    {!rows.length && <p>{t('categoryBudgetEmpty')}</p>}
    {!selected && categories.length > 0 && <p id="category-budget-pick-hint">{t('categoryBudgetPick')}</p>}
    <div className="settings-budget-edit__actions category-budgets__pick" role="group" aria-describedby={!selected && categories.length > 0 ? 'category-budget-pick-hint' : undefined}>{categories.map(c => {
      const b = budgetsById.get(c.id);
      return <button type="button" className="btn btn-secondary" key={c.id} onClick={e => { editorTrigger.current = e.currentTarget; setSelected(c.id); setAmount(b ? formatAmountForInput(b.monthlyLimit, locale) : ''); setThreshold(String(b?.warningThresholdPercent ?? 80)); setRevision(b?.updatedAt ?? null); setTouched(false); setError(false); }}>{c.name}{b ? ` · ${formatAmount(b.monthlyLimit, currency)} · ${b.warningThresholdPercent}%` : ''}</button>;
    })}</div>
    {selected && <form className="settings-budget-edit" onSubmit={e => { e.preventDefault(); setTouched(true); void save(); }}>
      <h3>{categories.find(c => c.id === selected)?.name}</h3>
      <label className="field"><span className="field__label">{t('categoryBudgetLimit')}</span><input autoFocus className="field__input" inputMode="decimal" value={amount} onChange={e => { setTouched(true); setAmount(e.target.value); }} aria-invalid={showAmountError || undefined} aria-describedby={showAmountError ? "category-budget-error" : undefined} /></label>
      <label className="field"><span className="field__label">{t('categoryBudgetThreshold')}</span><input className="field__input" inputMode="numeric" value={threshold} onChange={e => { setTouched(true); setThreshold(e.target.value); }} aria-invalid={showThresholdError || undefined} aria-describedby={showThresholdError ? "category-budget-error" : undefined} /></label>
      {showValidationError && <p id="category-budget-error" className="category-budgets__error" role="alert">{t('categoryBudgetInvalid')}</p>}{error && <p className="category-budgets__error" role="alert">{t('categoryBudgetConflict')}</p>}
      <div className="settings-budget-edit__actions"><button className="btn btn-primary" disabled={!valid || saving}>{t('actionSave')}</button>
      {budgetsById.has(selected) ? <button type="button" className="btn btn-secondary" disabled={saving} onClick={() => setConfirmRemoval(true)}>{t('categoryBudgetRemove')}</button> : null}
      <button type="button" className="btn btn-secondary" disabled={saving} onClick={() => { setSelected(null); editorTrigger.current?.focus(); }}>{t('actionCancel')}</button></div>
    </form>}
    <ConfirmDialog
      open={confirmRemoval && selected !== null && budgetsById.has(selected)}
      title={t('categoryBudgetRemove')}
      message={t('categoryBudgetRemoveConfirm', { name: categories.find(c => c.id === selected)?.name ?? '' })}
      confirmLabel={t('categoryBudgetRemove')}
      onConfirm={() => { setConfirmRemoval(false); void save(true); }}
      onCancel={() => setConfirmRemoval(false)}
    />
  </section>;
}

export function CategoryBudgetInsights({
  categories,
  expenses,
  incomplete,
  onManage,
  cutoffMillis,
}: {
  onManage?: () => void;
  categories: Category[];
  expenses: Expense[];
  incomplete: boolean;
  /** Local-midnight start of tomorrow: rows at/after it are upcoming, not spent. */
  cutoffMillis?: number;
}) {
  const { t, locale } = useTranslation();
  const state = useCategoryBudgets();
  const currency = usePreferencesStore(s => s.currency);
  const privacyMode = usePreferencesStore(s => s.privacyMode);
  const fmt = (value: number) => maskAmount(formatAmount(value, currency, true, locale), privacyMode);
  const progress = useMemo(
    () => categoryBudgetProgress(state.rows, categories, expenses, cutoffMillis),
    [state.rows, categories, expenses, cutoffMillis],
  );
  const cached = incomplete || state.incomplete;
  const empty = progress.length === 0;
  return (
    <section className={`card settings-budget-edit category-budgets${empty ? ' category-budgets--empty' : ''}`} aria-label={t('categoryBudgetTitle')}>
      <h2>{t('categoryBudgetTitle')}</h2>
      <p>{t('categoryBudgetCurrent')}</p>
      {cached && <p role="status">{t('categoryBudgetIncomplete')}</p>}
      {empty && (
        <>
          <p>{t('categoryBudgetEmpty')}</p>
          {onManage && <button type="button" className="btn btn-secondary" onClick={onManage}>{t('categoryBudgetTitle')}</button>}
        </>
      )}
      {progress.map(p => (
        <div className="settings-budget-edit" key={p.categoryId}>
          <CategoryIconTile iconName={p.category.iconName} color={colorIntToHex(p.category.colorInt)} size={32} />
          <h3>{p.category.name}</h3>
          <p className="tabular-nums">
            {t(p.upcoming > 0 ? 'categoryBudgetAnticipated' : 'categoryBudgetSpent')}: {fmt(p.spent)} / {fmt(p.monthlyLimit)}
            <span className="category-budget-percent"> · {Math.round(p.percent)}%</span>
          </p>
          <progress
            max={100}
            value={Math.min(100, Math.round(p.percent))}
            data-state={p.state}
            aria-label={p.category.name}
            aria-valuetext={`${Math.round(p.percent)}%`}
          />
          {p.upcoming > 0 && (
            // Additive clarification (F-05): the progress above keeps its anticipated
            // meaning; this line separates actual from future-dated spending.
            <p className="category-budget-split tabular-nums">
              {t('categoryBudgetSpentToDate')}: {fmt(p.spentToDate)} · {t('categoryBudgetUpcoming')}: {fmt(p.upcoming)}
            </p>
          )}
          {(!cached || p.state !== 'normal') && (
            <p className={`category-budget-state category-budget-state--${p.state}`}>
              {t(p.state === 'over'
                ? 'categoryBudgetOver'
                : p.state === 'projected'
                  ? 'categoryBudgetProjected'
                  : p.state === 'reached'
                    ? 'categoryBudgetReached'
                    : p.state === 'warning'
                      ? 'categoryBudgetWarning'
                      : 'categoryBudgetNormal')}
            </p>
          )}
          {(!cached || p.overspent > 0) && (
            <p className="tabular-nums">{t(p.state === 'projected' ? 'categoryBudgetProjectedOver' : p.overspent > 0 ? 'categoryBudgetOverspent' : 'categoryBudgetRemaining')}: {fmt(p.overspent || p.remaining)}</p>
          )}
        </div>
      ))}
    </section>
  );
}
