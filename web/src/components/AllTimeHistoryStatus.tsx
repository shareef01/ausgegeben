import { useTranslation } from '@/i18n';
import type { HistoryStatus } from '@/services/allTimeHistoryStore';

export function AllTimeHistoryStatus({
  status,
  refresh,
}: {
  status?: HistoryStatus;
  refresh: () => void;
}) {
  const { t } = useTranslation();
  if (!status || status.error) return null;
  const message = status.hasPendingWrites ? 'historyPending'
    : status.syncing ? 'historySyncing'
    : status.fromCache ? 'historyCached'
    : 'historyUnverified';
  return (
    <div className="settings-sync-error">
      {!status.verified && <p className="settings-sync-error__text" role="status">{t(message)}</p>}
      {!status.syncing && (
        <button type="button" className="settings-sync-error__retry" onClick={refresh}>
          {t('historyRefresh')}
        </button>
      )}
    </div>
  );
}
