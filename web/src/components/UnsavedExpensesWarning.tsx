import { useEffect, useMemo, useState } from 'react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { maskAmount } from '@/components/ui';
import { useTranslation } from '@/i18n';
import { useAuthStore } from '@/services/authStore';
import { watchUnsavedExpenses } from '@/services/expenseSubmission';
import { usePreferencesStore } from '@/services/preferencesStore';
import { useToastStore } from '@/services/toastStore';
import { resolveUnsavedExpense, useUnsavedExpensesStore, type UnsavedExpense } from '@/services/unsavedExpenses';
import { formatAmount } from '@/utils/currency';
import { formatDateLabel } from '@/utils/periodUtils';

/**
 * Transactions that were reported as saved offline and then refused by the server
 * (SYNC-001). In the app shell, like the recurring warning, because totals on every tab are
 * missing them. An entry leaves only when it is saved or explicitly discarded.
 */
export function UnsavedExpensesWarning({ onRetry }: { onRetry: (expense: UnsavedExpense) => void }) {
  const { t } = useTranslation();
  const uid = useAuthStore((s) => s.user?.uid);
  const items = useUnsavedExpensesStore((s) => s.items);
  const { currency, locale, privacyMode } = usePreferencesStore();
  const [discarding, setDiscarding] = useState<UnsavedExpense | null>(null);
  useEffect(() => {
    setDiscarding(null);
    return uid ? watchUnsavedExpenses(uid) : undefined;
  }, [uid]);
  const own = useMemo(() => items.filter((item) => item.uid === uid), [items, uid]);
  if (own.length === 0) return null;
  return (
    <>
      <section className="recurring-warning" data-testid="unsaved-expenses-warning">
        <p className="recurring-warning__text" role="alert">{t('unsavedWarning', { count: String(own.length) })}</p>
        <ul className="unsaved-warning__list">
          {own.map((item) => {
            const { amount, dateMillis, note } = item.content;
            const label = [
              maskAmount(formatAmount(amount, currency, true, locale), privacyMode),
              formatDateLabel(dateMillis, locale),
              note,
            ].filter(Boolean).join(' · ');
            const labelId = `unsaved-${item.operationId}`;
            return (
              <li key={item.operationId} className="unsaved-warning__item">
                <span id={labelId}>{label}</span>
                <div className="unsaved-warning__actions">
                  <button type="button" className="recurring-warning__review" aria-describedby={labelId} onClick={() => onRetry(item)}>
                    {t('unsavedRetry')}
                  </button>
                  <button type="button" className="recurring-warning__review" aria-describedby={labelId} onClick={() => setDiscarding(item)}>
                    {t('unsavedDiscard')}
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      </section>
      <ConfirmDialog
        open={discarding !== null}
        title={t('unsavedDiscardTitle')}
        message={t('unsavedDiscardBody')}
        confirmLabel={t('unsavedDiscard')}
        onConfirm={() => {
          const item = discarding;
          setDiscarding(null);
          if (item) void resolveUnsavedExpense(item).catch(() => useToastStore.getState().show(t('unsavedDiscardFailed')));
        }}
        onCancel={() => setDiscarding(null)}
      />
    </>
  );
}
