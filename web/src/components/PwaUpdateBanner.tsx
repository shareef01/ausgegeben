import { useEffect, useRef, useState } from 'react';
import { useTranslation } from '@/i18n';
import { hasQueuedWrites } from '@/services/queuedWrites';
import { hasCriticalOperations, requestReloadWhenSafe, useStaleBuildStore } from '@/services/staleBuild';
import { useToastStore } from '@/services/toastStore';

/**
 * Surfaces waiting VitePWA service-worker updates (`registerType: 'prompt'`)
 * without interrupting in-flight writes or critical operations (backup restore,
 * account deletion, unsaved drafts).
 */
export function PwaUpdateBanner() {
  const { t } = useTranslation();
  const waitingForWork = useStaleBuildStore((s) => s.waitingForWrites);
  const [needRefresh, setNeedRefresh] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const updateSwRef = useRef<((reloadPage?: boolean) => Promise<void>) | null>(null);

  useEffect(() => {
    if (import.meta.env.MODE === 'test' || typeof window === 'undefined' || !('serviceWorker' in navigator)) {
      return;
    }
    let cancelled = false;
    void import('virtual:pwa-register')
      .then(({ registerSW }) => {
        if (cancelled) return;
        const updateSW = registerSW({
          immediate: false,
          // A worker activated in another tab can take control of this one, and
          // a new write can start between clicking Reload and activation.
          onNeedReload() {
            if (!cancelled) setNeedRefresh(false);
            requestReloadWhenSafe();
          },
          onNeedRefresh() {
            if (!cancelled) {
              setDismissed(false);
              setNeedRefresh(true);
            }
          },
        });
        updateSwRef.current = updateSW;
      })
      .catch(() => {
        // Service worker unavailable (e.g. dev mode or non-PWA context).
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!waitingForWork && (!needRefresh || dismissed)) return null;

  const handleReload = () => {
    if (hasQueuedWrites() || hasCriticalOperations()) {
      useToastStore.getState().show(t('queuedWritesKeepTabOpen'));
      return;
    }
    const updateSW = updateSwRef.current;
    if (updateSW) {
      void updateSW(true);
    } else {
      requestReloadWhenSafe();
    }
  };

  return (
    <div className="pwa-update-banner" role="status" aria-live="polite">
      <p className="pwa-update-banner__text">
        {t(waitingForWork ? 'pwaUpdateFinishing' : 'pwaUpdateAvailable')}
      </p>
      {!waitingForWork && <div className="pwa-update-banner__actions">
        <button
          type="button"
          className="pwa-update-banner__btn pwa-update-banner__btn--primary"
          onClick={handleReload}
        >
          {t('pwaUpdateReload')}
        </button>
        <button
          type="button"
          className="pwa-update-banner__btn"
          onClick={() => setDismissed(true)}
        >
          {t('pwaUpdateLater')}
        </button>
      </div>}
    </div>
  );
}
