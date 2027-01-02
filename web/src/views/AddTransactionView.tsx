import type { TransactionType } from '@/models/types';
import { useAddTransactionViewModel } from '@/viewmodels/useAddTransactionViewModel';
import { useTranslation } from '@/i18n';
import { SignatureText } from '@/components/ui';
import { CategoryLucideIcon } from '@/components/CategoryLucideIcon';
import { IosSegmentedControl } from '@/components/IosSegmentedControl';
import { IconCheck, IconClose } from '@/components/Icons';
import { amountPlaceholder, colorIntToHex, currencySymbol, formatAmount } from '@/utils/currency';
import { hasArithmeticOperator, parseAmountExpression } from '@/utils/amountExpression';
import { toMinorUnits } from '@/utils/money';
import { usePreferencesStore } from '@/services/preferencesStore';
import { useToastStore } from '@/services/toastStore';
import type { UnsavedExpense } from '@/services/unsavedExpenses';
import { useRecordSessionStore } from '@/services/recordSessionStore';
import { deleteSavedExpense } from '@/services/expenseSubmission';
import { useRef, useEffect, useLayoutEffect, useCallback, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useCssProps } from '@/utils/cssVars';
import { dayKey, localDayStartMillis, toDateInputValue, withDateInputValue } from '@/utils/periodUtils';
import { useHaptics } from '@/hooks/useHaptics';
import { useLocalDay } from '@/hooks/useLocalDay';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import { useBodyScrollLock } from '@/hooks/useBodyScrollLock';
import { ConfirmDialog } from '@/components/ConfirmDialog';

interface AddTransactionViewProps {
  expenseId?: string;
  /** What the server refused, to be corrected and saved again; an edit also has `expenseId`. */
  unsaved?: UnsavedExpense;
  suspended?: boolean;
  onClose: () => void;
  onSaved: () => void;
  onManageCategories?: (type: TransactionType) => void;
}

export function AddTransactionView({
  expenseId,
  unsaved,
  suspended = false,
  onClose,
  onSaved,
  onManageCategories,
}: AddTransactionViewProps) {
  const { t } = useTranslation();
  const currency = usePreferencesStore((s) => s.currency);
  const locale = usePreferencesStore((s) => s.locale);
  const vm = useAddTransactionViewModel(expenseId, unsaved);
  const haptics = useHaptics();
  const amountInputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const catsRailRef = useRef<HTMLDivElement>(null);
  const manageCategoriesRef = useRef<HTMLButtonElement>(null);
  const wasSuspended = useRef(false);
  const preConfirmFocus = useRef<HTMLElement | null>(null);
  const [showDiscardConfirm, setShowDiscardConfirm] = useState(false);
  const [categorySearch, setCategorySearch] = useState({ type: vm.form.transactionType, query: '' });
  const categoryQuery = categorySearch.type === vm.form.transactionType ? categorySearch.query : '';
  const normalizedQuery = categoryQuery.trim().toLocaleLowerCase(locale);
  const visibleCategories = normalizedQuery
    ? vm.categories.filter((category) => category.name.toLocaleLowerCase(locale).includes(normalizedQuery))
    : vm.categories;

  // Dirty state comes from the view model, which compares the current values against
  // the ones this form opened with — for a new draft *and* for an edited transaction.
  // Prompting only for new drafts meant Escape/backdrop taps discarded edits silently.
  const hasUnsavedChanges = vm.isDirty;

  const requestClose = useCallback(() => {
    if (suspended || vm.saving) return;
    if (hasUnsavedChanges) {
      const focused = document.activeElement;
      preConfirmFocus.current = focused instanceof HTMLElement && dialogRef.current?.contains(focused) ? focused : null;
      haptics.light();
      setShowDiscardConfirm(true);
      return;
    }
    onClose();
  }, [suspended, vm.saving, hasUnsavedChanges, haptics, onClose]);

  const handleEscape = useCallback(() => {
    requestClose();
  }, [requestClose]);
  // Keep the original launcher across the temporary category and discard overlays.
  useLayoutEffect(() => {
    const launcher = document.activeElement;
    return () => {
      if (launcher instanceof HTMLElement) launcher.focus({ preventScroll: true });
    };
  }, []);
  useFocusTrap(!suspended && !showDiscardConfirm, dialogRef, handleEscape, false);
  useBodyScrollLock(!suspended);

  useEffect(() => {
    if (!showDiscardConfirm && preConfirmFocus.current) {
      preConfirmFocus.current.focus();
      preConfirmFocus.current = null;
    }
  }, [showDiscardConfirm]);

  useEffect(() => {
    if (!vm.ready || suspended) return;
    if (wasSuspended.current && manageCategoriesRef.current) {
      manageCategoriesRef.current.focus();
    } else {
      amountInputRef.current?.focus({ preventScroll: !wasSuspended.current });
    }
  }, [vm.ready, suspended]);

  useEffect(() => {
    const rail = catsRailRef.current;
    if (!vm.ready || suspended || !vm.form.categoryId || !rail) return;
    const horizontalOverflow = rail.scrollWidth > rail.clientWidth;
    const verticalOverflow = rail.scrollHeight > rail.clientHeight;
    if (!horizontalOverflow && !verticalOverflow) return;
    const selected = rail.querySelector<HTMLElement>('.add-txn__cat--selected');
    if (!selected) return;
    const tile = selected.getBoundingClientRect();
    const bounds = rail.getBoundingClientRect();
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const verticalOffset = tile.top < bounds.top
      ? tile.top - bounds.top
      : Math.max(0, tile.bottom - bounds.bottom);
    rail.scrollBy({
      left: horizontalOverflow ? tile.left - bounds.left - (bounds.width - tile.width) / 2 : 0,
      top: verticalOverflow ? verticalOffset : 0,
      behavior: reduceMotion ? 'auto' : 'smooth',
    });
  }, [vm.ready, suspended, vm.form.categoryId, vm.categories, normalizedQuery]);

  const { reloadCategories } = vm;
  useEffect(() => {
    if (wasSuspended.current && !suspended) void reloadCategories();
    wasSuspended.current = suspended;
  }, [suspended, reloadCategories]);

  const amountError = vm.error === t('errorValidAmount');
  const categoryError = vm.error === t('errorChooseCategory');
  // Each error region has its own id. The three messages are mutually exclusive today
  // (`vm.error` is one string), but a shared id was a trap: any future change that shows a
  // field error beside the form-level one would emit duplicate ids, and `aria-describedby`
  // would silently resolve to whichever copy came first in the DOM.
  const amountErrorId = amountError ? 'add-txn-amount-error' : undefined;
  const categoryErrorId = categoryError ? 'add-txn-category-error' : undefined;

  const recentExpenses = useRecordSessionStore((s) => s.recentExpenses);
  const vmCategories = vm.categories;

  // Recent categories for the active type (up to 4), derived passively with zero extra reads.
  const recentCategories = useMemo(() => {
    if (vmCategories.length <= 4) return [];
    const byId = new Map(vmCategories.map((c) => [c.id, c]));
    const seen = new Set<string>();
    const out: typeof vmCategories = [];
    for (const exp of recentExpenses) {
      if (exp.transactionType !== vm.form.transactionType) continue;
      if (seen.has(exp.categoryId)) continue;
      const cat = byId.get(exp.categoryId);
      if (cat) {
        seen.add(cat.id);
        out.push(cat);
        if (out.length >= 4) break;
      }
    }
    return out;
  }, [recentExpenses, vmCategories, vm.form.transactionType]);

  // Recent non-empty notes for the selected category (falling back to same type), up to 4 chips.
  const recentNotes = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const exp of recentExpenses) {
      if (exp.transactionType !== vm.form.transactionType) continue;
      if (vm.form.categoryId && exp.categoryId !== vm.form.categoryId) continue;
      const note = exp.note?.trim();
      if (!note || seen.has(note.toLowerCase())) continue;
      seen.add(note.toLowerCase());
      out.push(note);
      if (out.length >= 4) break;
    }
    return out;
  }, [recentExpenses, vm.form.transactionType, vm.form.categoryId]);

  const parsedExprAmount = useMemo(
    () => parseAmountExpression(vm.form.amountInput, locale),
    [vm.form.amountInput, locale],
  );
  const showMathPreview = hasArithmeticOperator(vm.form.amountInput) && parsedExprAmount !== null && parsedExprAmount > 0;

  // Soft duplicate detection for new entries: same calendar day + category + exact minor-unit amount.
  const duplicateMatch = useMemo(() => {
    if (vm.isEditing || !parsedExprAmount || parsedExprAmount <= 0 || !vm.form.categoryId) return null;
    const targetMinor = toMinorUnits(parsedExprAmount);
    const targetDay = dayKey(vm.form.dateMillis);
    return recentExpenses.find(
      (exp) =>
        !exp.deleted &&
        exp.transactionType === vm.form.transactionType &&
        exp.categoryId === vm.form.categoryId &&
        toMinorUnits(exp.amount) === targetMinor &&
        dayKey(exp.dateMillis) === targetDay,
    ) ?? null;
  }, [vm.isEditing, parsedExprAmount, vm.form.categoryId, vm.form.dateMillis, vm.form.transactionType, recentExpenses]);

  const today = useLocalDay();
  const todayIso = toDateInputValue(today);
  const yesterdayIso = toDateInputValue(localDayStartMillis(today, -1));
  const currentDateIso = toDateInputValue(vm.form.dateMillis);

  const handleCategoryKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp'].includes(e.key)) return;
    const buttons = Array.from(catsRailRef.current?.querySelectorAll<HTMLButtonElement>('.add-txn__cat') ?? []);
    if (buttons.length === 0) return;
    const activeIndex = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (activeIndex < 0) return;
    e.preventDefault();
    const delta = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1;
    const nextIndex = (activeIndex + delta + buttons.length) % buttons.length;
    buttons[nextIndex]?.focus();
  };

  const handleSave = async (keepOpen = false) => {
    const result = await vm.save();
    if (result.ok) {
      haptics.success();
      const savedNotice = result.queued
        ? t(result.queuedInTabOnly ? 'transactionQueuedTabOnly' : 'transactionQueued')
        : vm.isEditing ? t('transactionUpdated') : t('transactionSaved');
      const message = result.budgetAlert
        ? `${savedNotice} · ${result.budgetAlert}`
        : savedNotice;
      const savedId = result.savedId;
      if (!vm.isEditing && savedId && !result.queued) {
        useToastStore.getState().show(
          message,
          t('actionUndo'),
          () => {
            void deleteSavedExpense(savedId).catch(() => {});
          },
        );
      } else {
        useToastStore.getState().show(message);
      }
      if (keepOpen && !vm.isEditing) {
        vm.resetForNextEntry();
        requestAnimationFrame(() => amountInputRef.current?.focus());
      } else {
        onSaved();
      }
    }
  };

  return (
    <>
    <div
      className={`fixed inset-0 z-[200] safe-overlay bg-background/80 backdrop-blur-xl flex items-center justify-center${suspended ? ' safe-overlay--suspended' : ''}`}
      onClick={requestClose}
      inert={suspended || showDiscardConfirm || undefined}
    >
      <div
        ref={dialogRef}
        className={`card--pro add-txn${!vm.ready ? ' add-txn--loading' : ''}`}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby={vm.ready ? 'add-txn-title' : undefined}
        aria-label={vm.ready ? undefined : t('loading')}
        tabIndex={-1}
      >
        {!vm.ready ? (
          <div role="status" aria-live="polite">{t('loading')}</div>
        ) : (
        <>
        <div className="add-txn__header">
          <h2 id="add-txn-title" className="modal-title add-txn__title">
            <SignatureText text={vm.isEditing ? t('editTransaction') : t('addTransaction')} />
          </h2>
          <button type="button" className="icon-btn" onClick={requestClose} aria-label={t('actionClose')} disabled={vm.saving}>
            <IconClose width={20} height={20} aria-hidden />
          </button>
        </div>

        <form
          id="transaction-form"
          className="add-txn__body"
          inert={vm.loadFailed || undefined}
          onSubmit={(e) => {
            e.preventDefault();
            if (!vm.saving && !vm.loadFailed) void handleSave();
          }}
        >
          <IosSegmentedControl
            aria-label={t('recordTypeFilter')}
            options={(['expense', 'income', 'transfer'] as TransactionType[]).map((type) => ({
              value: type,
              label: t(`type${type.charAt(0).toUpperCase()}${type.slice(1)}` as 'typeExpense' | 'typeIncome' | 'typeTransfer'),
            }))}
            value={vm.form.transactionType}
            onChange={(type) => {
              setCategorySearch({ type, query: '' });
              vm.setForm((f) => ({ ...f, transactionType: type }));
            }}
          />

          <div className="field add-txn__field--amount">
            <label htmlFor="txn-amount" className="field__label">{t('addAmountLabel')}</label>
            <div className="add-txn__amount">
              <span className="add-txn__currency" aria-hidden>{currencySymbol(currency)}</span>
              <input
                id="txn-amount"
                ref={amountInputRef}
                className="field__input add-txn__amount-input"
                placeholder={amountPlaceholder(locale)}
                inputMode="decimal"
                value={vm.form.amountInput}
                onChange={(e) => vm.setAmountInput(e.target.value)}
                disabled={vm.loadFailed}
                aria-invalid={amountError || undefined}
                aria-describedby={amountErrorId ? `txn-currency ${amountErrorId}` : 'txn-currency'}
              />
              <span id="txn-currency" className="sr-only">{currency}</span>
            </div>
            {showMathPreview ? (
              <p className="add-txn__math-preview tabular-nums" role="status" aria-live="polite">
                = {formatAmount(parsedExprAmount!, currency, true, locale)}
              </p>
            ) : null}
            {amountError ? (
              <p id="add-txn-amount-error" className="add-txn__error" role="alert">{vm.error}</p>
            ) : null}
          </div>

          <div className="field add-txn__field--date">
            <div className="add-txn__date-header">
              <label htmlFor="txn-date" className="field__label">{t('dateLabel')}</label>
              <div className="add-txn__date-chips" role="group" aria-label={t('dateLabel')}>
                <button
                  type="button"
                  className={`add-txn__quick-chip${currentDateIso === todayIso ? ' add-txn__quick-chip--active' : ''}`}
                  aria-pressed={currentDateIso === todayIso}
                  disabled={vm.loadFailed}
                  onClick={() => vm.setForm((f) => ({ ...f, dateMillis: withDateInputValue(todayIso, f.dateMillis) }))}
                >
                  {t('addQuickToday')}
                </button>
                <button
                  type="button"
                  className={`add-txn__quick-chip${currentDateIso === yesterdayIso ? ' add-txn__quick-chip--active' : ''}`}
                  aria-pressed={currentDateIso === yesterdayIso}
                  disabled={vm.loadFailed}
                  onClick={() => vm.setForm((f) => ({ ...f, dateMillis: withDateInputValue(yesterdayIso, f.dateMillis) }))}
                >
                  {t('addQuickYesterday')}
                </button>
              </div>
            </div>
            <input
              id="txn-date"
              type="date"
              min="2000-01-01"
              max="2099-12-31"
              className="field__input"
              value={currentDateIso}
              disabled={vm.loadFailed}
              onChange={(e) => {
                if (!e.target.value) return;
                vm.setForm((f) => ({ ...f, dateMillis: withDateInputValue(e.target.value, f.dateMillis) }));
              }}
            />
          </div>

          <div className="field add-txn__field--cats">
            <div className="add-txn__category-header">
              <div className="field__label" id="txn-category-label">{t('addCategoryLabel')}</div>
              {onManageCategories ? (
                <button ref={manageCategoriesRef} type="button" className="btn btn-secondary" onClick={() => onManageCategories(vm.form.transactionType)}>
                  {t(vm.categories.length ? 'settingsCategories' : 'addCategory')}
                </button>
              ) : null}
            </div>
            {recentCategories.length > 0 && !categoryQuery ? (
              <div className="add-txn__recent-row" role="group" aria-label={t('addRecentCategories')}>
                <span className="add-txn__recent-label">{t('addRecentCategories')}</span>
                {recentCategories.map((cat) => {
                  const selected = vm.form.categoryId === cat.id;
                  return (
                    <button
                      key={`recent-${cat.id}`}
                      type="button"
                      className={`add-txn__quick-chip${selected ? ' add-txn__quick-chip--active' : ''}`}
                      aria-label={`${t('addRecentCategories')}: ${cat.name}`}
                      aria-pressed={selected}
                      onClick={() => vm.setForm((f) => ({ ...f, categoryId: cat.id! }))}
                    >
                      {cat.name}
                    </button>
                  );
                })}
              </div>
            ) : null}
            {vm.categories.length >= 8 || categoryQuery ? (
              <input
                className="field__input"
                type="search"
                aria-label={t('addSearchCategories')}
                placeholder={t('addSearchCategories')}
                value={categoryQuery}
                onChange={(e) => setCategorySearch({ type: vm.form.transactionType, query: e.target.value })}
                onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault(); }}
              />
            ) : null}
            <div
              ref={catsRailRef}
              className="add-txn__cats"
              role="group"
              aria-labelledby="txn-category-label"
              aria-invalid={categoryError || undefined}
              aria-describedby={categoryErrorId}
              onKeyDown={handleCategoryKeyDown}
            >
              {vm.categories.length === 0 ? (
                <div className="categories-empty add-txn__cats-empty">
                  <p className="categories-empty__text">{t('categoriesEmptyForType')}</p>
                </div>
              ) : visibleCategories.length === 0 ? (
                <p className="categories-empty__text add-txn__cats-empty" role="status">{t('addNoMatchingCategories')}</p>
              ) : (
                visibleCategories.map((cat) => {
                  const selected = vm.form.categoryId === cat.id;
                  return (
                    <button
                      key={cat.id}
                      type="button"
                      className={`add-txn__cat${selected ? ' add-txn__cat--selected' : ''}`}
                      onClick={() => vm.setForm((f) => ({ ...f, categoryId: cat.id! }))}
                      aria-pressed={selected}
                      title={cat.name}
                    >
                      {selected ? (
                        <span className="add-txn__cat-check" aria-hidden>
                          <IconCheck width={12} height={12} strokeWidth={3} />
                        </span>
                      ) : null}
                      <CatIcon color={colorIntToHex(cat.colorInt)}>
                        <CategoryLucideIcon iconName={cat.iconName} size={22} />
                      </CatIcon>
                      <span className="add-txn__cat-name">{cat.name}</span>
                    </button>
                  );
                })
              )}
            </div>
            {categoryError ? (
              <p id="add-txn-category-error" className="add-txn__error" role="alert">{vm.error}</p>
            ) : null}
          </div>

          <div className="field add-txn__field--note">
            <label htmlFor="txn-note" className="field__label">{t('noteLabel')}</label>
            <input
              id="txn-note"
              className="field__input"
              maxLength={2000}
              placeholder={t('notePlaceholder')}
              value={vm.form.note}
              onChange={(e) => vm.setForm((f) => ({ ...f, note: e.target.value }))}
            />
            {recentNotes.length > 0 && !vm.form.note.trim() ? (
              <div className="add-txn__recent-row" role="group" aria-label={t('addRecentNotes')}>
                {recentNotes.map((suggestion) => (
                  <button
                    key={suggestion}
                    type="button"
                    className="add-txn__quick-chip"
                    onClick={() => vm.setForm((f) => ({ ...f, note: suggestion }))}
                  >
                    {suggestion}
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          {duplicateMatch ? (
            <p className="add-txn__duplicate-notice" role="status">
              {t('addDuplicateWarning', { amount: formatAmount(duplicateMatch.amount, currency, true, locale) })}
            </p>
          ) : null}

          {/* Field errors sit under their field (above); anything else, such as a failed
              save, stays at the end of the form. */}
          {vm.error && !amountError && !categoryError ? (
            <p id="add-txn-form-error" className="add-txn__error" role="alert">{vm.error}</p>
          ) : null}
        </form>

        <div className="add-txn__footer">
          {vm.loadFailed ? (
            <>
              <button
                type="button"
                className="btn btn-secondary add-txn__save"
                onClick={() => void vm.reload()}
              >
                {t('actionRetry')}
              </button>
              <button
                type="button"
                className="btn btn-primary add-txn__save"
                onClick={onClose}
              >
                {t('actionClose')}
              </button>
            </>
          ) : (
            <div className="add-txn__footer-actions">
              {!vm.isEditing && !vm.isRetrying ? (
                <button
                  type="button"
                  className="btn btn-secondary add-txn__save-another"
                  disabled={vm.saving}
                  onClick={() => void handleSave(true)}
                >
                  {t('addSaveAndAnother')}
                </button>
              ) : null}
              <button
                type="submit"
                form="transaction-form"
                className="btn btn-primary add-txn__save"
                disabled={vm.saving}
              >
                {vm.saving ? (
                  <span className="add-txn__saving">
                    <span className="add-txn__spinner" aria-hidden />
                    <span>{t('actionSaving')}</span>
                  </span>
                ) : t('actionSave')}
              </button>
            </div>
          )}
        </div>
        </>
        )}
      </div>
    </div>
    <ConfirmDialog
      open={showDiscardConfirm}
      title={t('addUnsavedTitle')}
      message={t('addUnsavedBody')}
      confirmLabel={t('addDiscard')}
      cancelLabel={t('actionCancel')}
      onConfirm={() => {
        vm.discardDraft();
        setShowDiscardConfirm(false);
        onClose();
      }}
      onCancel={() => setShowDiscardConfirm(false)}
    />
    </>
  );
}

/** A category tile's coloured icon; shared with the recurring-transaction editor. */
export function CatIcon({ color, children }: { color: string; children: ReactNode }) {
  const ref = useCssProps<HTMLSpanElement>({ '--cat-color': color });
  return (
    <span ref={ref} className="add-txn__cat-icon">
      {children}
    </span>
  );
}
