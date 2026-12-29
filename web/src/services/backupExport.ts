import packageJson from '../../package.json';
import type { TranslationKey } from '@/i18n';
import { expenseRepository } from '@/repositories/expenseRepository';
import { useAuthStore } from '@/services/authStore';
import { createBackup, createBackupBlob, validateBackup, type AusgegebenBackup } from '@/services/backupFormat';
import { recordBackupExported } from '@/services/backupReminder';
import { MAX_BACKUP_FILE_BYTES } from '@/services/backupRestore';
import { categoryBudgetRepository } from '@/services/categoryBudgets';
import { usePreferencesStore } from '@/services/preferencesStore';
import { recurringRepository } from '@/services/recurringRepository';
import { downloadBlob } from '@/utils/downloadBlob';

/** Hands the file to the browser. Returns the message to show. */
export function saveBackupFile(uid: string, backup: AusgegebenBackup, truncated: boolean): TranslationKey {
  const blob = createBackupBlob(backup);
  downloadBlob(blob, `ausgegeben-backup-${new Date().toISOString().slice(0, 10)}.json`);
  if (!truncated) recordBackupExported(uid);
  if (blob.size > MAX_BACKUP_FILE_BYTES) return 'settingsExportBackupOversize';
  return truncated ? 'settingsExportBackupTruncated' : 'settingsExportBackupOk';
}

/** Exports the signed-in account. Returns the message to show, or null when signed out. */
export async function exportAccountBackup(): Promise<TranslationKey | null> {
  const exportUid = useAuthStore.getState().user?.uid;
  if (!exportUid) return null;
  const { currency, monthlyBudget, locale, themeMode } = usePreferencesStore.getState();
  try {
    const expenses = await expenseRepository.getAllExpensesForBackup();
    const categories = await expenseRepository.getAllCategoriesFromServer();
    const categoryBudgets = await categoryBudgetRepository.getAll(exportUid, true);
    const recurringTemplates = await recurringRepository.getAll(exportUid, true);
    const recurringReceipts = await recurringRepository.getAllReceipts(exportUid, true);
    if (useAuthStore.getState().user?.uid !== exportUid) throw new Error('AUTH_ACCOUNT_CHANGED');
    const backup = createBackup({
      categoryBudgets,
      recurring: {
        templates: recurringTemplates,
        receipts: recurringReceipts,
      },
      preferences: {
        currency,
        monthlyBudget,
        locale,
        themeMode,
        preferencesUpdatedAt: usePreferencesStore.getState().preferencesUpdatedAt,
      },
      categories,
      expenses,
      appVersion: packageJson.version,
    });
    if (!validateBackup(backup).valid) throw new Error('BACKUP_EXPORT_UNSUPPORTED_DATA');
    return saveBackupFile(exportUid, backup, false);
  } catch {
    return 'settingsExportFailed';
  }
}
