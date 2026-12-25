import { useTranslation } from '@/i18n';
import { useState } from 'react';
import { allTimeHistoryStore, HISTORY_RECONCILIATION_LIMIT, type HistoryStatus } from '@/services/allTimeHistoryStore';
import { useAuthStore } from '@/services/authStore';
import { ConfirmDialog } from '@/components/ConfirmDialog';

const checkMessages = {
  reading: 'historyCheckReading',
  cancelled: 'historyCheckCancelled',
  checked: 'historyCheckComplete',
  busy: 'historyCheckBusy',
  changed: 'historyCheckChanged',
  limit: 'historyCheckLimit',
  quota: 'historyCheckQuota',
  denied: 'historyCheckDenied',
  unavailable: 'historyCheckUnavailable',
  failed: 'historyCheckFailed',
} as const;

export function AllTimeHistoryStatus({
  status,
  refresh,
}: {
  status?: HistoryStatus;
  refresh: () => void;
}) {
  const { t } = useTranslation();
  const uid = useAuthStore(state => state.user?.uid);
  const [confirm, setConfirm] = useState(false);
  if (!status) return null;
  const check = status.reconciliation;
  if (status.error && !check?.phase) return null;
  const message = status.hasPendingWrites ? 'historyPending'
    : status.syncing ? 'historySyncing'
    : status.fromCache ? 'historyCached'
    : 'historyUnverified';
  return (
    <div className="settings-sync-error">
      {!status.verified && !status.error && <p className="settings-sync-error__text" role="status">{t(message)}</p>}
      {!status.syncing && !status.error && !check?.running && (
        <button type="button" className="settings-sync-error__retry" onClick={refresh}>
          {t('historyRefresh')}
        </button>
      )}
      {check?.phase && <p className="settings-sync-error__text" role="status">{t(checkMessages[check.phase])}</p>}
      {uid && check?.canStart && (
        <button type="button" className="settings-sync-error__retry" onClick={() => setConfirm(true)}>
          {t('historyCheckAction')}
        </button>
      )}
      {uid && check?.phase === 'reading' && (
        <button type="button" className="settings-sync-error__retry" onClick={() => allTimeHistoryStore.cancelReconciliation(uid)}>
          {t('actionCancel')}
        </button>
      )}
      {uid && (
        <ConfirmDialog
          open={confirm && check?.canStart === true}
          title={t('historyCheckAction')}
          message={t('historyCheckCost', { count: new Intl.NumberFormat().format(HISTORY_RECONCILIATION_LIMIT + 1) })}
          confirmLabel={t('historyCheckAction')}
          destructive={false}
          onCancel={() => setConfirm(false)}
          onConfirm={() => {
            setConfirm(false);
            void allTimeHistoryStore.reconcile(uid);
          }}
        />
      )}
    </div>
  );
}
