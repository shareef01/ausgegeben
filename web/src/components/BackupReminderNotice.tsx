import { useEffect, useState } from 'react';
import { useTranslation } from '@/i18n';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { useAuthStore } from '@/services/authStore';
import { isBackupDue, loadBackupReminder, snoozeBackupReminder, useBackupReminder } from '@/services/backupReminder';
import { getFirebaseAuth } from '@/services/firebase';
import { useToastStore } from '@/services/toastStore';
import { formatFullDate } from '@/utils/periodUtils';

/**
 * Asks for a backup file once a month (OPS-002). Hidden offline, because an export reads the
 * whole account from the server.
 */
export function BackupReminderNotice() {
  const { t } = useTranslation();
  const user = useAuthStore((s) => s.user);
  const uid = user?.uid;
  const isOnline = useOnlineStatus();
  const reminder = useBackupReminder(uid);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (uid) loadBackupReminder(uid);
  }, [uid]);
  if (!uid || !user?.emailVerified || !isOnline || !reminder) return null;
  const createdAt = Date.parse(getFirebaseAuth()?.currentUser?.metadata.creationTime ?? '');
  if (!isBackupDue(reminder, Number.isNaN(createdAt) ? null : createdAt, Date.now())) return null;

  const exportNow = async () => {
    setBusy(true);
    // On demand: the export code is needed once a month.
    const message = await import('@/services/backupExport')
      .then((module) => module.exportAccountBackup(), () => 'settingsExportFailed' as const);
    setBusy(false);
    if (message) useToastStore.getState().show(t(message));
  };
  return (
    <section className="verify-banner" aria-label={t('backupReminderTitle')} data-testid="backup-reminder">
      <p className="verify-banner__text">{t('backupReminderTitle')}</p>
      <p className="verify-banner__info">
        {reminder.exportedAt ? `${t('backupLastExported', { date: formatFullDate(reminder.exportedAt) })} ` : ''}
        {t('backupReminderBody')}
      </p>
      <div className="verify-banner__actions">
        <button type="button" className="verify-banner__btn verify-banner__btn--primary" disabled={busy} onClick={() => void exportNow()}>
          {t('backupReminderExport')}
        </button>
        <button type="button" className="verify-banner__dismiss" disabled={busy} onClick={() => snoozeBackupReminder(uid)}>
          {t('backupReminderLater')}
        </button>
      </div>
    </section>
  );
}
