import { downloadBlob } from '@/utils/downloadBlob';
import { CategoryBudgetManager } from '@/components/CategoryBudgets';
import { useState, type ReactNode, useRef, useCallback, useEffect } from 'react';
import { RecurringManager } from '@/components/RecurringManager';
import { PageTitle } from '@/components/ui';
import {
  IconMoon,
  IconGlobe,
  IconCurrency,
  IconGauge,
  IconLayers,
  IconDownload,
  IconCheck,
  IconSettings,
  IconShield,
  IconEyeOff,
} from '@/components/Icons';
import { usePreferencesStore } from '@/services/preferencesStore';
import { useAuthStore } from '@/services/authStore';
import { authService } from '@/services/authService';
import { preferencesSync, PREFS_SYNC_ERROR_NETWORK, PREFS_SYNC_ERROR_PERMISSION } from '@/services/preferencesSync';
import { LocalCleanupError } from '@/services/localCleanup';
import { useTranslation, type Locale, type TranslationKey } from '@/i18n';
import { currencyLabel, formatAmount, formatAmountForInput, parseAmount, SUPPORTED_CURRENCIES } from '@/utils/currency';
import type { ThemeMode } from '@/models/types';
import { themePalettes } from '@/theme/tokens';
import { expenseRepository } from '@/repositories/expenseRepository';
import { exportCsv } from '@/utils/analytics';
import { useToastStore } from '@/services/toastStore';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import { useBodyScrollLock } from '@/hooks/useBodyScrollLock';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { SettingsRow, type IconComponent, type IconTint } from '@/components/SettingsRow';
import {
  ReplaceUnresolvedBanner,
  SettingsBackupDialogs,
  SettingsBackupRows,
  useSettingsBackup,
} from '@/views/SettingsBackup';
import packageJson from '../../package.json';
import { useCssProps } from '@/utils/cssVars';
import { applyErrorReportingPreference } from '@/services/errorSink';
import { readErrorReportingEnabled, writeErrorReportingEnabled } from '@/services/errorReportPreference';
import { finishFirestoreRevocation, FirestoreStorageRetainedError, isPersistentStorageEnabled, PERSISTENT_STORAGE_KEY, setPersistentStorageEnabled } from '@/services/firebase';
import { hasQueuedWrites } from '@/services/queuedWrites';
import { handleRadioGroupKeyDown, radioTabIndex } from '@/utils/radioGroupKeys';

const ERROR_REPORTING_AVAILABLE = Boolean(import.meta.env.VITE_ERROR_REPORT_URL?.trim());

const THEME_OPTIONS: { key: ThemeMode; labelKey: TranslationKey }[] = [
  { key: 'system', labelKey: 'themeSystem' },
  { key: 'light', labelKey: 'themeLight' },
  { key: 'dark', labelKey: 'themeDark' },
  { key: 'amoled', labelKey: 'themeAmoled' },
  { key: 'midnight', labelKey: 'themeMidnight' },
  { key: 'ocean', labelKey: 'themeOcean' },
  { key: 'forest', labelKey: 'themeForest' },
  { key: 'sunset', labelKey: 'themeSunset' },
  { key: 'lavender', labelKey: 'themeLavender' },
  { key: 'soft_light', labelKey: 'themeSoftLight' },
];

interface SettingsViewProps {
  onManageCategories: () => void;
  isOnline?: boolean;
  pendingChanges?: boolean;
}

export function SettingsView({ onManageCategories, isOnline = true, pendingChanges = false }: SettingsViewProps) {
  const { t } = useTranslation();
  const currency = usePreferencesStore((s) => s.currency);
  const locale = usePreferencesStore((s) => s.locale);
  const themeMode = usePreferencesStore((s) => s.themeMode);
  const highContrast = usePreferencesStore((s) => s.highContrast);
  const privacyMode = usePreferencesStore((s) => s.privacyMode);
  const monthlyBudget = usePreferencesStore((s) => s.monthlyBudget);
  const user = useAuthStore((s) => s.user);
  const syncError = useAuthStore((s) => s.syncError);
  const setCurrency = usePreferencesStore((s) => s.setCurrency);
  const setLocale = usePreferencesStore((s) => s.setLocale);
  const setThemeMode = usePreferencesStore((s) => s.setThemeMode);
  const setHighContrast = usePreferencesStore((s) => s.setHighContrast);
  const setPrivacyMode = usePreferencesStore((s) => s.setPrivacyMode);
  const setMonthlyBudget = usePreferencesStore((s) => s.setMonthlyBudget);
  const [showTheme, setShowTheme] = useState(false);
  const [showCurrency, setShowCurrency] = useState(false);
  const [showLanguage, setShowLanguage] = useState(false);
  const [showSignOutConfirm, setShowSignOutConfirm] = useState(false);
  const [showDeleteAccountConfirm, setShowDeleteAccountConfirm] = useState(false);
  const [showExportTruncatedConfirm, setShowExportTruncatedConfirm] = useState(false);
  const [pendingExportCsv, setPendingExportCsv] = useState<{ csv: string; owner: string } | null>(null);
  const backupState = useSettingsBackup();
  const [deletingAccount, setDeletingAccount] = useState(false);
  const [deletePassword, setDeletePassword] = useState('');
  const [deleteAccountError, setDeleteAccountError] = useState<string | null>(null);
  const [editBudget, setEditBudget] = useState(false);
  const [budgetInput, setBudgetInput] = useState('');
  const [deletionPending, setDeletionPending] = useState(false);
  const [reportErrors, setReportErrors] = useState(() => readErrorReportingEnabled());
  const [persistentStorage, setPersistentStorage] = useState(() => isPersistentStorageEnabled());
  const [storageChangePending, setStorageChangePending] = useState(false);
  const [persistentAuth, setPersistentAuth] = useState(() => authService.isPersistentAuth());
  const budgetInputRef = useRef<HTMLInputElement>(null);
  const parsedBudget = parseAmount(budgetInput, locale);
  // Upper bound mirrors firestore.rules' validPreferences (< 1e9): without it a
  // fat-fingered value passes the client and fails the write with a generic
  // permission error that names no field.
  const canSaveBudget = parsedBudget != null && parsedBudget > 0 && parsedBudget < 1_000_000_000;
  const budgetInvalid = budgetInput.length > 0 && !canSaveBudget;

  useEffect(() => {
    const syncConsent = (event: StorageEvent) => {
      if (event.key === PERSISTENT_STORAGE_KEY || event.key === null) {
        setPersistentStorage(isPersistentStorageEnabled());
      }
    };
    window.addEventListener('storage', syncConsent);
    return () => window.removeEventListener('storage', syncConsent);
  }, []);

  async function changeTrustedDevice(enabled: boolean): Promise<void> {
    if (!user || useAuthStore.getState().user?.uid !== user.uid) return;
    if (enabled && hasQueuedWrites()) {
      useToastStore.getState().show(t('settingsTrustedDevicePendingWrites'));
      return;
    }
    setStorageChangePending(true);
    try {
      await setPersistentStorageEnabled(enabled);
      if (enabled && !hasQueuedWrites()) window.location.reload();
    } catch (error) {
      setPersistentStorage(isPersistentStorageEnabled());
      if (error instanceof FirestoreStorageRetainedError) return;
      useToastStore.getState().show(
        t('settingsTrustedDeviceCleanupFailed'),
        t('actionRetry'),
        () => void changeTrustedDevice(enabled),
      );
    } finally {
      setPersistentStorage(isPersistentStorageEnabled());
      if (!enabled) void finishFirestoreRevocation();
      setStorageChangePending(false);
    }
  }

  const saveBudget = useCallback(() => {
    if (!canSaveBudget || parsedBudget == null) return;
    setMonthlyBudget(parsedBudget);
    setEditBudget(false);
    useToastStore.getState().show(t('settingsBudgetSet'));
  }, [canSaveBudget, parsedBudget, setMonthlyBudget, t]);

  const clearBudget = useCallback(() => {
    setMonthlyBudget(null);
    setEditBudget(false);
    useToastStore.getState().show(t('settingsBudgetCleared'));
  }, [setMonthlyBudget, t]);

  // Surfaces an account stuck mid-deletion: the cloud wipe went through but the Auth
  // delete did not, so ensureSeeded is refusing to re-seed and the account has no
  // categories. Settings is where the user already is when they hit that toast.
  useEffect(() => {
    if (!user) {
      setDeletionPending(false);
      return;
    }
    let active = true;
    void expenseRepository
      .isAccountDeletionPending()
      .then((pending) => {
        if (active) setDeletionPending(pending);
      })
      .catch(() => {
        if (active) setDeletionPending(false);
      });
    return () => {
      active = false;
    };
  }, [user]);

  const downloadCsv = (csv: string, truncated: boolean) => {
    // U+FEFF so Excel on Windows reads the file as UTF-8. Without it Excel assumes the
    // system ANSI code page and mangles every umlaut — "Lebensmittel & Getränke" becomes
    // mojibake — which matters because German is a first-class locale here and CSV export
    // is the app's data-portability promise. Added at the file layer, not in exportCsv(),
    // so the CSV string itself stays pure and its parity tests keep asserting exact bytes.
    const blob = new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' });
    downloadBlob(blob, 'ausgegeben-export.csv');
    useToastStore.getState().show(truncated ? t('settingsExportTruncated') : t('settingsExportOk'));
  };

  const exportData = async () => {
    const owner = useAuthStore.getState().user?.uid;
    if (!owner) return;
    try {
      const { items: expenses, truncated } = await expenseRepository.getAllExpensesCapped(5_000);
      const categories = await expenseRepository.getAllCategoriesFromServer();
      if (useAuthStore.getState().user?.uid !== owner) throw new Error('AUTH_ACCOUNT_CHANGED');
      const csv = exportCsv(expenses, categories, t('recordUnknownCategory'));
      if (truncated) {
        setPendingExportCsv({ csv, owner });
        setShowExportTruncatedConfirm(true);
        return;
      }
      downloadCsv(csv, false);
    } catch {
      useToastStore.getState().show(t('settingsExportFailed'));
    }
  };

  const displayName = user?.displayName?.trim()
    || user?.email?.split('@')[0]
    || t('settingsCloudAccount');
  const initial = displayName.charAt(0).toUpperCase();
  const syncErrorText = syncError === PREFS_SYNC_ERROR_PERMISSION
    ? t('settingsSyncErrorPermission')
    : syncError === PREFS_SYNC_ERROR_NETWORK
      ? t('settingsSyncErrorNetwork')
      : syncError
        ? t('settingsSyncErrorGeneric')
        : null;

  return (
    <>
      <div className="settings-page">
        <header className="settings-page__header">
          <PageTitle text={t('screenSettings')} icon={IconSettings} />
        </header>

        {syncErrorText ? (
          <div className="settings-sync-error" role="alert">
            <p className="settings-sync-error__text">{syncErrorText}</p>
            <button
              type="button"
              className="settings-sync-error__retry"
              onClick={() => preferencesSync.retry()}
            >
              {t('settingsSyncRetry')}
            </button>
          </div>
        ) : null}

        {user && deletionPending ? (
          <div className="settings-deletion-pending" role="alert">
            <p className="settings-deletion-pending__text">{t('settingsDeletionPending')}</p>
            <div className="settings-deletion-pending__actions">
              <button
                type="button"
                className="settings-deletion-pending__action"
                disabled={deletingAccount}
                onClick={() => setShowDeleteAccountConfirm(true)}
              >
                {t('settingsDeletionFinish')}
              </button>
            </div>
          </div>
        ) : null}

        <ReplaceUnresolvedBanner backup={backupState} />

        {user ? (
          <section className="settings-account card card--elevated" aria-label={t('settingsCloudAccount')}>
            <div className="settings-account__avatar" aria-hidden>{initial}</div>
            <div className="settings-account__meta">
              <div className="settings-account__name">{displayName}</div>
              {user.email ? <div className="settings-account__email">{user.email}</div> : null}
              <div className="settings-account__badge">
                {t(!user.emailVerified ? 'settingsAccountUnverified'
                  : !isOnline ? 'settingsAccountOffline'
                  : pendingChanges ? 'queuedWritesPending'
                  : syncError ? 'settingsAccountSyncProblem' : 'settingsAccountSyncEnabled')}
              </div>
            </div>
            <div className="settings-account__actions">
              <button
                type="button"
                className="settings-signout-btn"
                onClick={() => setShowSignOutConfirm(true)}
              >
                {t('settingsSignOut')}
              </button>
            </div>
          </section>
        ) : null}

        <div className="settings-grid">
          <Section title={t('settingsPreferences')}>
            <SettingsRow icon={IconMoon} iconTint="accent" title={t('settingsTheme')} subtitle={t(THEME_OPTIONS.find((opt) => opt.key === themeMode)?.labelKey ?? 'themeSystem')} onClick={() => setShowTheme(true)} />
            <label className="settings-row settings-row--static settings-row--toggle">
              <span className="settings-row__icon-tile" data-tint="accent">
                <IconShield width={18} height={18} strokeWidth={2} />
              </span>
              <span className="settings-row__label">
                <span className="settings-row__title">{t('settingsHighContrast')}</span>
                <span className="settings-row__sub">{t('settingsHighContrastSub')}</span>
              </span>
              <input
                type="checkbox"
                className="settings-row__toggle"
                checked={highContrast}
                aria-label={t('settingsHighContrast')}
                onChange={(event) => setHighContrast(event.target.checked)}
              />
            </label>
            <label className="settings-row settings-row--static settings-row--toggle">
              <span className="settings-row__icon-tile" data-tint="accent">
                <IconEyeOff width={18} height={18} strokeWidth={2} />
              </span>
              <span className="settings-row__label">
                <span className="settings-row__title">{t('privacyModeToggle')}</span>
                <span className="settings-row__sub">{t('privacyModeSub')}</span>
              </span>
              <input
                type="checkbox"
                className="settings-row__toggle"
                checked={privacyMode}
                aria-label={t('privacyModeToggle')}
                onChange={(event) => setPrivacyMode(event.target.checked)}
              />
            </label>
            <SettingsRow icon={IconGlobe} iconTint="accent" title={t('settingsLanguage')} subtitle={locale === 'de' ? t('langGerman') : t('langEnglish')} onClick={() => setShowLanguage(true)} />
            <SettingsRow icon={IconCurrency} iconTint="income" title={t('settingsCurrency')} subtitle={currencyLabel(currency)} onClick={() => setShowCurrency(true)} />
            {editBudget ? (
              <div className="settings-budget-edit">
                <input
                  ref={budgetInputRef}
                  className="field__input"
                  type="text"
                  inputMode="decimal"
                  placeholder={t('budgetPlaceholder')}
                  aria-label={t('settingsMonthlyLimit')}
                  aria-invalid={budgetInvalid || undefined}
                  aria-describedby={budgetInvalid ? 'budget-hint' : undefined}
                  value={budgetInput}
                  onChange={(e) => {
                    const input = e.target.value;
                    if (input === '' || /^[\d.,]*$/.test(input)) {
                      setBudgetInput(input);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      saveBudget();
                    } else if (e.key === 'Escape') {
                      setEditBudget(false);
                    }
                  }}
                  autoFocus
                />
                {budgetInvalid ? (
                  <p id="budget-hint" className="auth-page__field-hint auth-page__field-hint--error" role="status">
                    {t('budgetInvalidHint')}
                  </p>
                ) : null}
                <div className="settings-budget-edit__actions">
                  <button
                    type="button"
                    className="btn btn-secondary flex-1 px-4 py-2.5 rounded-xl border border-surface-border settings-budget-edit__clear"
                    onClick={clearBudget}
                  >
                    {t('actionClear')}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary flex-1 px-4 py-2.5 rounded-xl border border-surface-border"
                    onClick={() => setEditBudget(false)}
                  >
                    {t('actionCancel')}
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary flex-1 px-4 py-2.5 rounded-xl font-bold"
                    disabled={!canSaveBudget}
                    onClick={saveBudget}
                  >
                    {t('actionSave')}
                  </button>
                </div>
              </div>
            ) : (
              <SettingsRow
                icon={IconGauge}
                iconTint="neutral"
                title={t('settingsMonthlyLimit')}
                subtitle={monthlyBudget ? formatAmount(monthlyBudget, currency) : t('settingsMonthlyLimitNotSet')}
                onClick={() => {
                  setBudgetInput(
                    monthlyBudget != null ? formatAmountForInput(monthlyBudget, locale) : '',
                  );
                  setEditBudget(true);
                }}
              />
            )}
          </Section>

          <CategoryBudgetManager />
          <Section title={t('settingsData')}>
            <RecurringManager />
            <SettingsRow icon={IconLayers} iconTint="accent" title={t('settingsCategories')} subtitle={t('settingsCategoriesSub')} onClick={onManageCategories} />
            <SettingsRow icon={IconDownload} iconTint="neutral" title={t('settingsExport')} subtitle={t('settingsExportSub')} onClick={() => void exportData()} />
            <SettingsBackupRows backup={backupState} />
            <label className="settings-row settings-row--static settings-row--toggle">
              <span className="settings-row__icon-tile" data-tint="neutral">
                <IconSettings width={18} height={18} strokeWidth={2} />
              </span>
              <span className="settings-row__label">
                <span className="settings-row__title">{t('settingsTrustedDevice')}</span>
                <span className="settings-row__sub">{t('settingsTrustedDeviceSub')}</span>
              </span>
              <input
                type="checkbox"
                className="settings-row__toggle"
                checked={persistentStorage}
                aria-label={t('settingsTrustedDevice')}
                disabled={storageChangePending}
                onChange={(event) => void changeTrustedDevice(event.target.checked)}
              />
            </label>
            <label className="settings-row settings-row--static settings-row--toggle">
              <span className="settings-row__icon-tile" data-tint="accent">
                <IconShield width={18} height={18} strokeWidth={2} />
              </span>
              <span className="settings-row__label">
                <span className="settings-row__title">{t('settingsPersistentAuth')}</span>
                <span className="settings-row__sub">{t('settingsPersistentAuthSub')}</span>
              </span>
              <input
                type="checkbox"
                className="settings-row__toggle"
                checked={persistentAuth}
                aria-label={t('settingsPersistentAuth')}
                onChange={(event) => {
                  const enabled = event.target.checked;
                  void authService.setPersistentAuth(enabled)
                    .then(() => {
                      setPersistentAuth(enabled);
                    })
                    .catch(() => useToastStore.getState().show(t('settingsLocalCleanupFailed')));
                }}
              />
            </label>
          </Section>

          <Section title={t('settingsAbout')}>
            {ERROR_REPORTING_AVAILABLE ? (
              <label className="settings-row settings-row--static settings-row--toggle">
                <span className="settings-row__icon-tile" data-tint="neutral">
                  <IconSettings width={18} height={18} strokeWidth={2} />
                </span>
                <span className="settings-row__label">
                  <span className="settings-row__title">{t('settingsErrorReporting')}</span>
                  <span className="settings-row__sub">{t('settingsErrorReportingSub')}</span>
                </span>
                <input
                  type="checkbox"
                  className="settings-row__toggle"
                  checked={reportErrors}
                  aria-label={t('settingsErrorReporting')}
                  onChange={(event) => {
                    const enabled = event.target.checked;
                    writeErrorReportingEnabled(enabled);
                    applyErrorReportingPreference(enabled);
                    setReportErrors(enabled);
                  }}
                />
              </label>
            ) : null}
            <SettingsRow
              icon={IconSettings}
              iconTint="neutral"
              title={t('settingsVersion')}
              subtitle={t('settingsVersionSubtitle', { version: packageJson.version })}
            />
            <p className="settings-about-note">{t('settingsRemindersPhoneOnly')}</p>
          </Section>
        </div>

        {/* Deleting the account lives apart from signing out, under its own heading and
            explanation, so the one irreversible action never shares a slot with a routine one. */}
        {user ? (
          <section className="settings-section settings-danger" aria-labelledby="settings-danger-title">
            <h2 id="settings-danger-title" className="settings-section__title">{t('settingsDangerZone')}</h2>
            <div className="settings-group settings-danger__body">
              <p className="settings-danger__text">{t('settingsDeleteAccountExplain')}</p>
              <button
                type="button"
                className="settings-signout-btn settings-delete-account-btn"
                disabled={deletingAccount}
                onClick={() => setShowDeleteAccountConfirm(true)}
              >
                {t('settingsDeleteAccount')}
              </button>
            </div>
          </section>
        ) : null}
      </div>

      <ConfirmDialog
        open={showSignOutConfirm}
        title={t('settingsSignOut')}
        message={pendingChanges ? `${t('settingsSignOutConfirm')} ${t('settingsSignOutPendingWarning')}` : t('settingsSignOutConfirm')}
        confirmLabel={t('settingsSignOut')}
        cancelLabel={t('actionCancel')}
        onConfirm={() => {
          setShowSignOutConfirm(false);
          void authService.signOut().catch((err: unknown) => {
            if (err instanceof Error && err.message === 'pending_sign_out_writes') {
              useToastStore.getState().show(t('settingsSignOutPendingWarning'));
              return;
            }
            if (err instanceof Error && err.message === 'unsaved_sign_out_transactions') {
              useToastStore.getState().show(t('settingsSignOutUnsavedWarning'));
              return;
            }
            const retryable = err instanceof LocalCleanupError && err.result.retryable;
            useToastStore.getState().show(
              t(retryable ? 'settingsLocalCleanupRetrying' : 'settingsLocalCleanupFailed'),
            );
          });
        }}
        onCancel={() => setShowSignOutConfirm(false)}
      />

      <ConfirmDialog
        open={showExportTruncatedConfirm}
        title={t('settingsExport')}
        message={t('settingsExportTruncatedConfirm')}
        confirmLabel={t('settingsExportTruncatedContinue')}
        cancelLabel={t('actionCancel')}
        destructive={false}
        onConfirm={() => {
          const exportSnapshot = pendingExportCsv;
          setShowExportTruncatedConfirm(false);
          setPendingExportCsv(null);
          if (exportSnapshot && useAuthStore.getState().user?.uid === exportSnapshot.owner) {
            downloadCsv(exportSnapshot.csv, true);
          }
        }}
        onCancel={() => {
          setShowExportTruncatedConfirm(false);
          setPendingExportCsv(null);
        }}
      />

      <SettingsBackupDialogs backup={backupState} />

      <ConfirmDialog
        open={showDeleteAccountConfirm}
        title={t('settingsDeleteAccount')}
        // Stays open on a wrong password so the user can retry without losing context.
        confirmDisabled={deletingAccount || deletePassword.length === 0}
        message={
          <>
            <p className="confirm-dialog__message">{t('settingsDeleteAccountConfirm')}</p>
            <label className="field">
              <span className="field__label">{t('settingsDeleteAccountPassword')}</span>
              <input
                className="field__input"
                type="password"
                autoComplete="current-password"
                value={deletePassword}
                disabled={deletingAccount}
                aria-invalid={Boolean(deleteAccountError) || undefined}
                aria-describedby={deleteAccountError ? 'delete-account-error' : undefined}
                onChange={(e) => {
                  setDeletePassword(e.target.value);
                  setDeleteAccountError(null);
                }}
              />
            </label>
            {deleteAccountError ? (
              <p id="delete-account-error" className="confirm-dialog__error" role="alert">{deleteAccountError}</p>
            ) : null}
          </>
        }
        confirmLabel={t('settingsDeleteAccount')}
        cancelLabel={t('actionCancel')}
        onConfirm={() => {
          setDeletingAccount(true);
          setDeleteAccountError(null);
          void authService.deleteAccount(deletePassword)
            .then(() => {
              setShowDeleteAccountConfirm(false);
              setDeletePassword('');
              useToastStore.getState().show(t('settingsDeleteAccountOk'));
            })
            .catch((err: unknown) => {
              const code = err instanceof Error ? err.message : '';
              if (code === 'wrong_password') {
                setDeleteAccountError(t('authErrorInvalid'));
                return;
              }
              setShowDeleteAccountConfirm(false);
              setDeletePassword('');
              const localCleanup = err instanceof LocalCleanupError ? err.result : null;
              useToastStore.getState().show(
                code === 'too_many_requests'
                  ? t('settingsDeleteAccountTooManyAttempts')
                  : localCleanup
                    ? t(localCleanup.retryable
                        ? 'settingsDeleteAccountLocalCleanupRetrying'
                        : 'settingsDeleteAccountLocalCleanupFailed')
                  : code === 'deletion_incomplete'
                    ? t('settingsDeleteAccountIncomplete')
                    : t('settingsDeleteAccountFailed'),
              );
            })
            .finally(() => setDeletingAccount(false));
        }}
        onCancel={() => {
          if (deletingAccount) return;
          setShowDeleteAccountConfirm(false);
          setDeletePassword('');
          setDeleteAccountError(null);
        }}
      />

      {showLanguage ? (
        <Modal title={t('settingsLanguage')} onClose={() => setShowLanguage(false)}>
          <div role="radiogroup" aria-label={t('settingsLanguage')} onKeyDown={handleRadioGroupKeyDown}>
            {(['en', 'de'] as Locale[]).map((code, index, all) => (
              <PickerOptionRow
                key={code}
                icon={IconGlobe}
                tint="accent"
                label={code === 'de' ? t('langGerman') : t('langEnglish')}
                selected={locale === code}
                tabIndex={radioTabIndex(locale === code, index, all.includes(locale))}
                onClick={() => { setLocale(code); setShowLanguage(false); }}
              />
            ))}
          </div>
        </Modal>
      ) : null}

      {showTheme ? (
        <Modal title={t('settingsChooseTheme')} onClose={() => setShowTheme(false)}>
          <div className="theme-picker" role="radiogroup" aria-label={t('settingsChooseTheme')} onKeyDown={handleRadioGroupKeyDown}>
            {THEME_OPTIONS.map((opt, index) => {
              const selected = themeMode === opt.key;
              return (
                <button
                  key={opt.key}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  tabIndex={radioTabIndex(selected, index, THEME_OPTIONS.some((o) => o.key === themeMode))}
                  className={`theme-picker__option${selected ? ' theme-picker__option--selected' : ''}`}
                  onClick={() => {
                    setThemeMode(opt.key);
                    requestAnimationFrame(() => setShowTheme(false));
                  }}
                >
                  <ThemeSwatch mode={opt.key} />
                  <span className="theme-picker__meta">
                    <span className="theme-picker__label">{t(opt.labelKey)}</span>
                    {selected ? (
                      <IconCheck className="theme-picker__check" width={16} height={16} strokeWidth={2.5} aria-hidden />
                    ) : null}
                  </span>
                </button>
              );
            })}
          </div>
        </Modal>
      ) : null}

      {showCurrency ? (
        <Modal title={t('settingsChooseCurrency')} onClose={() => setShowCurrency(false)}>
          <p className="text-sm text-on-surface-variant mb-3">{t('settingsCurrencyNotice')}</p>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2" role="radiogroup" aria-label={t('settingsChooseCurrency')} onKeyDown={handleRadioGroupKeyDown}>
            {SUPPORTED_CURRENCIES.map((c, index) => (
              <PickerOptionRow
                key={c}
                icon={IconCurrency}
                tint="income"
                label={currencyLabel(c)}
                selected={currency === c}
                tabIndex={radioTabIndex(currency === c, index, SUPPORTED_CURRENCIES.some((code) => code === currency))}
                onClick={() => { setCurrency(c); setShowCurrency(false); }}
              />
            ))}
          </div>
        </Modal>
      ) : null}
    </>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="settings-section">
      <h2 className="settings-section__title">{title}</h2>
      <div className="settings-group">{children}</div>
    </section>
  );
}

const PICKER_TINT_CLASSES: Record<IconTint, { bg: string; text: string }> = {
  accent: { bg: 'bg-accent/10', text: 'text-accent' },
  income: { bg: 'bg-income/10', text: 'text-income' },
  expense: { bg: 'bg-expense/10', text: 'text-expense' },
  neutral: { bg: 'bg-on-surface/10', text: 'text-on-surface-variant' },
};

function PickerOptionRow({
  icon: Icon,
  tint = 'accent',
  label,
  selected,
  tabIndex,
  onClick,
}: {
  icon: IconComponent;
  tint?: IconTint;
  label: string;
  selected: boolean;
  tabIndex: 0 | -1;
  onClick: () => void;
}) {
  const { bg, text } = PICKER_TINT_CLASSES[tint];
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      tabIndex={tabIndex}
      className={`settings-row w-full flex items-center gap-4 p-4 rounded-xl transition-colors hover:bg-on-surface/5 ${selected ? bg : ''}`}
      onClick={onClick}
    >
      <span className="settings-row__icon-tile" data-tint={tint}>
        <Icon width={20} height={20} />
      </span>
      <span className="flex-1 text-left font-medium">{label}</span>
      {selected ? (
        <span className={text} aria-hidden>
          <IconCheck width={20} height={20} />
        </span>
      ) : null}
    </button>
  );
}

function ThemeSwatch({ mode }: { mode: ThemeMode }) {
  const colors =
    mode === 'system'
      ? [themePalettes.light.background, themePalettes.dark.background, themePalettes.dark.income]
      : (() => {
          const palette = themePalettes[mode] ?? themePalettes.dark;
          return [palette.background, palette.income, palette.expense];
        })();

  return (
    <span className="theme-swatch" aria-hidden>
      {colors.map((color, i) => (
        <SwatchBand key={i} color={color} />
      ))}
    </span>
  );
}

function SwatchBand({ color }: { color: string }) {
  const ref = useCssProps<HTMLSpanElement>({ '--swatch-color': color });
  return <span ref={ref} className="theme-swatch__band" />;
}

function Modal({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) {
  const { t } = useTranslation();
  const sheetRef = useRef<HTMLDivElement>(null);
  const handleEscape = useCallback(() => onClose(), [onClose]);
  useFocusTrap(true, sheetRef, handleEscape);
  useBodyScrollLock(true);
  return (
    <div className="overlay overlay--settings" onClick={onClose} role="presentation">
      <div ref={sheetRef} className="sheet sheet--settings" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-labelledby="settings-modal-title" tabIndex={-1}>
        <div className="sheet--settings__header">
          <h2 id="settings-modal-title" className="sheet--settings__title">{title}</h2>
          <button type="button" className="sheet--settings__close" onClick={onClose}>{t('actionClose')}</button>
        </div>
        <div className="sheet--settings__body">{children}</div>
      </div>
    </div>
  );
}
