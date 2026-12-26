import { useEffect, useState, lazy, Suspense, type JSX } from 'react';
import { ChevronDown } from 'lucide-react';
import { AppLoading } from '@/components/AppLoading';
import { AuthView } from '@/views/AuthView';
import { usePreferencesStore } from '@/services/preferencesStore';
import { useAuthStore } from '@/services/authStore';
import { authService } from '@/services/authService';
import { completeFirestoreHandover, finishFirestoreRevocation, hasPendingFirestoreRevocation, hasRetainedFirestoreStorage, needsFirestoreHandover, onRetainedFirestoreStorageChange, prepareFirebaseFirestore, PERSISTENT_STORAGE_KEY } from '@/services/firebase';
import { hasPendingLocalCleanup, onPendingLocalCleanupChange, retryPendingLocalCleanup } from '@/services/localCleanup';
import { purgeUntrustedAllTimeHistory } from '@/services/allTimeHistoryStore';
import { useTranslation } from '@/i18n';
import { guardChunkImport } from '@/services/staleBuild';
import { staleBuildModule } from '@/components/StaleBuildNotice';
import { applyTheme, resolveTheme, resolvedThemeName, writeStoredThemeMode } from '@/theme/tokens';

const SignedInApp = lazy(guardChunkImport(async () => {
  const [module] = await Promise.all([import('@/views/SignedInApp'), prepareFirebaseFirestore()]);
  return { default: module.SignedInApp };
}, () => staleBuildModule as never));

/** The interrupted-cleanup retry runs at most once per page load (see App). */
let launchCleanupRetried = false;

try {
  localStorage.removeItem('ausgegeben-preferences');
} catch {
  // Ignore quota / private-mode failures.
}

export function App(): JSX.Element {
  const { t } = useTranslation();
  const [sdkCacheRetained, setSdkCacheRetained] = useState(hasRetainedFirestoreStorage);
  const [revocationPending, setRevocationPending] = useState(hasPendingFirestoreRevocation);
  const [localCleanupPending, setLocalCleanupPending] = useState(hasPendingLocalCleanup);
  const [historyCleanupFailed, setHistoryCleanupFailed] = useState(false);
  const [handoverTriedFor, setHandoverTriedFor] = useState<string | null>(null);
  const themeMode = usePreferencesStore((s) => s.themeMode);
  const highContrast = usePreferencesStore((s) => s.highContrast);
  const locale = usePreferencesStore((s) => s.locale);
  const user = useAuthStore((s) => s.user);
  const authReady = useAuthStore((s) => s.ready);
  const endingSession = useAuthStore((s) => s.endingSession);

  useEffect(() => {
    authService.startListener();
    return () => authService.stopListener();
  }, []);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const contrastMq = window.matchMedia('(prefers-contrast: more)');
    const update = () => {
      const effectiveHighContrast = highContrast || contrastMq.matches;
      applyTheme(resolveTheme(themeMode, mq.matches, effectiveHighContrast), effectiveHighContrast);
      document.documentElement.dataset.themeName = resolvedThemeName(themeMode, mq.matches);
      writeStoredThemeMode(themeMode);
    };
    update();
    mq.addEventListener('change', update);
    contrastMq.addEventListener('change', update);
    return () => {
      mq.removeEventListener('change', update);
      contrastMq.removeEventListener('change', update);
    };
  }, [themeMode, highContrast]);

  useEffect(() => {
    // A session ending in this load runs the cleanup itself; if it left the marker, the
    // retry waits for the next launch rather than holding the sign-in form a second time.
    if (endingSession) launchCleanupRetried = true;
    // Not while a sign-out is still wiping: its own cleanup is running, and a concurrent
    // retry of the same marker would race it.
    if (authReady && !user && !endingSession) {
      usePreferencesStore.getState().resetPreferences();
      // A previous sign-out/account deletion may have been interrupted (a blocked
      // IndexedDB connection, denied storage, or the tab closing mid-wipe). Finish the
      // local wipe now, when no account is active, so the marker never lingers across a
      // new session. Once per load, and behind the same gate as a sign-out: a sign-in
      // racing the wipe would have its fresh Firestore instance terminated by it. A
      // sign-out in this load has just run the same steps itself, and a wipe that keeps
      // failing must not keep the sign-in form away; the marker waits for the next launch.
      if (!launchCleanupRetried && hasPendingLocalCleanup()) {
        launchCleanupRetried = true;
        const release = useAuthStore.getState().beginEndingSession();
        void retryPendingLocalCleanup().finally(release);
      }
    }
  }, [authReady, user, endingSession]);

  useEffect(() => {
    if (endingSession) return;
    let active = true;
    const reconcile = () => {
      setRevocationPending(hasPendingFirestoreRevocation());
      void finishFirestoreRevocation().then(() => {
        if (active) setRevocationPending(hasPendingFirestoreRevocation());
      });
      void purgeUntrustedAllTimeHistory().then(
        () => { if (active) setHistoryCleanupFailed(false); },
        () => { if (active) setHistoryCleanupFailed(true); },
      );
    };
    const storageChanged = (event: StorageEvent) => {
      if (event.key === PERSISTENT_STORAGE_KEY || event.key === null) reconcile();
    };
    reconcile();
    window.addEventListener('storage', storageChanged);
    // A formerly blocking tab may have closed while this page was idle.
    window.addEventListener('focus', reconcile);
    window.addEventListener('online', reconcile);
    return () => {
      active = false;
      window.removeEventListener('storage', storageChanged);
      window.removeEventListener('focus', reconcile);
      window.removeEventListener('online', reconcile);
    };
  }, [endingSession, user?.uid]);

  // An account that signs in while the previous one still has unsent writes: settle whose
  // Firestore instance this is before any screen subscribes to it.
  useEffect(() => {
    const uid = user?.uid;
    if (!uid || !needsFirestoreHandover()) return;
    let active = true;
    void completeFirestoreHandover().finally(() => { if (active) setHandoverTriedFor(uid); });
    return () => {
      active = false;
      setHandoverTriedFor(null);
    };
  }, [user?.uid]);

  useEffect(() => onRetainedFirestoreStorageChange(() => {
    setSdkCacheRetained(hasRetainedFirestoreStorage());
    setRevocationPending(hasPendingFirestoreRevocation());
  }), []);

  useEffect(() => onPendingLocalCleanupChange(() => setLocalCleanupPending(hasPendingLocalCleanup())), []);

  if (!authReady) return <AppLoading />;
  const showCleanupPending = localCleanupPending && !endingSession;
  const storageNotices = (historyCleanupFailed || showCleanupPending || sdkCacheRetained || revocationPending) ? (
    <section className="storage-notices" aria-label={t('settingsLocalStorageStatus')}>
      {historyCleanupFailed && <p className="storage-notices__item" role="alert">{t('settingsHistoryCleanupFailed')}</p>}
      {showCleanupPending && <p className="storage-notices__item" role="status">{t('settingsLocalCleanupPending')}</p>}
      {sdkCacheRetained && (
        <details className="storage-notices__item storage-notices__disclosure">
          <summary className="storage-notices__summary">
            <span>{t('settingsFirestoreStorageRetained')}</span>
            <ChevronDown size={18} aria-hidden="true" />
          </summary>
          <div className="storage-notices__details">
            <p>{t('settingsFirestoreStorageRecovery')}</p>
            <p>{t('settingsFirestoreStorageLeaveOff')}</p>
          </div>
        </details>
      )}
      {revocationPending && (
        <div className="storage-notices__item storage-notices__item--action">
          <p role="status">{t('settingsStorageRevocationPending')}</p>
          <button type="button" className="btn btn-secondary" onClick={() => void finishFirestoreRevocation()}>{t('actionRetry')}</button>
        </div>
      )}
    </section>
  ) : null;
  if (!user) return endingSession ? <AppLoading /> : <AuthView storageNotices={storageNotices} />;
  if (handoverTriedFor !== user.uid && needsFirestoreHandover()) return <AppLoading />;

  return (
    <Suspense fallback={<AppLoading />}>
      <SignedInApp key={user.uid} user={user} storageNotices={storageNotices} />
    </Suspense>
  );
}
