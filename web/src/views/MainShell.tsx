import { useState, useEffect, useRef, useCallback, lazy, Suspense, type FocusEvent, type JSX, type ReactNode } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { useCssProps } from '@/utils/cssVars';
import { usePreferencesStore } from '@/services/preferencesStore';
import { useRecordSessionStore } from '@/services/recordSessionStore';
import { RecordView } from '@/views/RecordView';
import { guardChunkImport, preloadChunks } from '@/services/staleBuild';
import { staleBuildModule } from '@/components/StaleBuildNotice';
// Lazy-loaded so their code (and the charts Insights pulls in) is split into
// on-demand chunks instead of the initial bundle — Record is the first view.
const loadInsights = () => import('@/views/InsightsView');
const loadSettings = () => import('@/views/SettingsView');
const loadAddTransaction = () => import('@/views/AddTransactionView');
const loadCategories = () => import('@/views/CategoriesView');
const loadRecurring = () => import('@/components/RecurringManager');
// Guarded: a chunk the deployed build no longer has schedules a reload once queued writes
// have synced, instead of crashing the app (see staleBuild.ts). The casts only widen the
// fallback notice to each view's props; it ignores them.
const InsightsView = lazy(guardChunkImport(() => loadInsights().then((m) => ({ default: m.InsightsView })), () => staleBuildModule as never));
const SettingsView = lazy(guardChunkImport(() => loadSettings().then((m) => ({ default: m.SettingsView })), () => staleBuildModule as never));
const AddTransactionView = lazy(guardChunkImport(() => loadAddTransaction().then((m) => ({ default: m.AddTransactionView })), () => staleBuildModule as never));
const CategoriesView = lazy(guardChunkImport(() => loadCategories().then((m) => ({ default: m.CategoriesView })), () => staleBuildModule as never));
/** Every on-demand chunk the signed-in shell can reach, warmed once the shell is idle. */
const SHELL_CHUNKS = [loadInsights, loadSettings, loadAddTransaction, loadCategories, loadRecurring];
import { ToastHost } from '@/components/ToastHost';
import { RecurringIssuesWarning } from '@/components/RecurringIssuesWarning';
import { BackupReminderNotice } from '@/components/BackupReminderNotice';
import { UnsavedExpensesWarning } from '@/components/UnsavedExpensesWarning';
import { PwaUpdateBanner } from '@/components/PwaUpdateBanner';
import { IconAdd, IconInsights, IconRecord, IconSettings } from '@/components/Icons';
import { AppBrandIcon } from '@/components/AppBrandIcon';
import { useTranslation } from '@/i18n';
import { useAuthStore } from '@/services/authStore';
import { authService } from '@/services/authService';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { useRecurringSync } from '@/services/recurringStore';
import {
  APP_TABS,
  readTabFromSearch,
  shouldPushTab,
  tabUrlFor,
  type AppTab,
} from '@/utils/tabHistory';
import { preferencesSync } from '@/services/preferencesSync';
import { useQueuedWritesStore } from '@/services/queuedWrites';
import { isFirestoreCachePersistent } from '@/services/firebase';
import type { UnsavedExpense } from '@/services/unsavedExpenses';
import type { TransactionType } from '@/models/types';

type TxnOverlay = null | { type: 'add' } | { type: 'edit'; expenseId: string } | { type: 'retry'; unsaved: UnsavedExpense };

export function MainShell({ storageNotices }: { storageNotices?: ReactNode }) {
  useRecurringSync();
  const { t } = useTranslation();
  const user = useAuthStore((s) => s.user);
  const isDesktop = useMediaQuery('(min-width: 768px)');
  const isOnline = useOnlineStatus();
  const queuedWritesPending = useQueuedWritesStore((s) => s.pending > 0);
  const privacyMode = usePreferencesStore((s) => s.privacyMode);
  const togglePrivacyMode = usePreferencesStore((s) => s.togglePrivacyMode);
  const mobileDockRef = useRef<HTMLDivElement>(null);
  const scrollByTabRef = useRef<Partial<Record<AppTab, number>>>({});
  // UX-4: the URL is the source of truth for the active tab, so Back/Forward, reload and a
  // copied link all agree with what is on screen. `?tab=` rather than a fragment because
  // `#app-main` belongs to the skip link.
  const [tab, setTab] = useState<AppTab>(() =>
    typeof window === 'undefined' ? 'record' : readTabFromSearch(window.location.search),
  );
  const [txnOverlay, setTxnOverlay] = useState<TxnOverlay>(() => {
    if (typeof window === 'undefined') return null;
    const params = new URLSearchParams(window.location.search);
    if (params.get('action') === 'add') {
      params.delete('action');
      const nextSearch = params.toString();
      const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash}`;
      window.history.replaceState(window.history.state, '', nextUrl);
      return { type: 'add' };
    }
    return null;
  });
  const [categoriesType, setCategoriesType] = useState<TransactionType | null>(null);
  const categoriesOpen = categoriesType !== null;
  useEffect(() => {
    setTxnOverlay(null);
    setCategoriesType(null);
  }, [user?.uid]);
  // Fetch the on-demand screens while this build's precache still holds them: once
  // evaluated they no longer depend on the cache, so a service-worker update that takes
  // over this tab later cannot leave Add or Settings unloadable (staleBuild.ts).
  useEffect(() => {
    const warm = () => void preloadChunks(SHELL_CHUNKS);
    if (typeof window.requestIdleCallback === 'function') {
      const handle = window.requestIdleCallback(warm, { timeout: 4000 });
      return () => window.cancelIdleCallback(handle);
    }
    const handle = window.setTimeout(warm, 1500);
    return () => window.clearTimeout(handle);
  }, []);
  const [visitedTabs, setVisitedTabs] = useState<Set<AppTab>>(() => new Set([tab]));
  const [verifyDismissed, setVerifyDismissed] = useState(false);
  const [verifyBusy, setVerifyBusy] = useState(false);
  const [verifyInfo, setVerifyInfo] = useState<string | null>(null);

  const showVerifyBanner = Boolean(isOnline && user && !user.emailVerified && !verifyDismissed);

  /** Keeps a view mounted once visited, so switching back does not refetch or reset it. */
  const rememberTab = (next: AppTab) => {
    setVisitedTabs((prev) => (prev.has(next) ? prev : new Set(prev).add(next)));
  };

  const selectTab = useCallback((next: AppTab) => {
    rememberTab(next);
    if (!shouldPushTab(next, tab)) return;
    scrollByTabRef.current[tab] = window.scrollY;
    window.history.pushState(window.history.state, '', tabUrlFor(window.location.search, window.location.hash, next));
    setTab(next);
    requestAnimationFrame(() => {
      window.scrollTo({ top: scrollByTabRef.current[next] ?? 0, behavior: 'instant' as ScrollBehavior });
    });
  }, [tab]);

  // Global keyboard shortcuts (desktop / keyboard power users; ignored in inputs or open modals).
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (txnOverlay || categoriesOpen) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.key === 'n') {
        e.preventDefault();
        setTxnOverlay({ type: 'add' });
      } else if (e.key === '/') {
        e.preventDefault();
        if (tab !== 'record') selectTab('record');
        requestAnimationFrame(() => {
          document.getElementById('record-search-input')?.focus();
        });
      } else if (e.key === 'p') {
        e.preventDefault();
        togglePrivacyMode();
      } else if (e.key === '1') {
        selectTab('record');
      } else if (e.key === '2') {
        selectTab('insights');
      } else if (e.key === '3') {
        selectTab('settings');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [txnOverlay, categoriesOpen, tab, selectTab, togglePrivacyMode]);

  const handleDrillDownCategory = useCallback((categoryId: string, periodKey: string, typeFilter?: 'expense' | 'income' | 'transfer') => {
    const recordPeriod = periodKey === 'all_time' || periodKey === 'this_month' || periodKey.startsWith('month:')
      ? periodKey
      : 'this_month';
    useRecordSessionStore.getState().requestDrillDown({
      period: recordPeriod,
      categoryId,
      typeFilter: typeFilter ?? 'all',
    });
    selectTab('record');
  }, [selectTab]);

  const handleManageBudgets = useCallback(() => {
    selectTab('settings');
    requestAnimationFrame(() => {
      document.getElementById('settings-category-budgets')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }, [selectTab]);

  // Back/Forward. The popstate handler re-reads the URL rather than trusting a stored index, so
  // a manual URL edit or a restored session behaves the same way.
  useEffect(() => {
    const onPopState = () => {
      const next = readTabFromSearch(window.location.search);
      rememberTab(next);
      setTab(next);
      // Focus is moved for history navigation only: a mouse/keyboard user who clicked a nav item
      // keeps their place in the nav, but someone who pressed Back has no idea where focus went,
      // so it lands on the region that just changed.
      const main = document.getElementById('app-main');
      if (main) main.focus({ preventScroll: false });
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  // Normalise the URL once on mount (`replaceState`, so no phantom history entry): the tab is
  // then always named, which is what makes a reload, a copied link and a Back-after-reload agree
  // with what is on screen.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('tab') === tab) return;
    window.history.replaceState(
      window.history.state,
      '',
      tabUrlFor(window.location.search, window.location.hash, tab),
    );
    // Mount-only: later changes go through selectTab / popstate.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const navItems: { id: AppTab; label: string; Icon: typeof IconRecord }[] = [
    { id: 'record', label: t('navRecord'), Icon: IconRecord },
    { id: 'insights', label: t('navInsights'), Icon: IconInsights },
    { id: 'settings', label: t('navSettings'), Icon: IconSettings },
  ];

  const tabContent: Record<AppTab, JSX.Element | null> = {
    record: (
      <RecordView
        active={tab === 'record'}
        onEdit={(id) => setTxnOverlay({ type: 'edit', expenseId: id })}
        onAdd={() => setTxnOverlay({ type: 'add' })}
      />
    ),
    insights: (
      <InsightsView
        onAdd={() => setTxnOverlay({ type: 'add' })}
        onManageBudgets={handleManageBudgets}
        onDrillDownCategory={handleDrillDownCategory}
      />
    ),
    settings: (
      <SettingsView
        onManageCategories={() => setCategoriesType('expense')}
        isOnline={isOnline}
        pendingChanges={queuedWritesPending}
      />
    ),
  };

  const resendVerification = async () => {
    setVerifyBusy(true);
    setVerifyInfo(null);
    try {
      await authService.resendVerificationEmail();
      setVerifyInfo(t('authVerifyEmailSent'));
    } catch {
      setVerifyInfo(t('authErrorGeneric'));
    } finally {
      setVerifyBusy(false);
    }
  };

  const refreshVerification = async () => {
    setVerifyBusy(true);
    setVerifyInfo(null);
    try {
      await authService.refreshUser();
    } catch {
      setVerifyInfo(t('authErrorGeneric'));
    } finally {
      setVerifyBusy(false);
    }
  };

  function keepFocusedControlAboveDock(event: FocusEvent<HTMLElement>) {
    const target = event.target;
    if (!mobileDockRef.current || target === event.currentTarget) return;
    const reveal = () => {
      const dock = mobileDockRef.current;
      if (!dock || document.activeElement !== target) return;
      const control = target.getBoundingClientRect();
      const bounds = dock.getBoundingClientRect();
      if (control.bottom > bounds.top && control.top < bounds.bottom &&
          control.right > bounds.left && control.left < bounds.right) {
        window.scrollBy(0, Math.ceil(control.bottom - bounds.top + 8));
      }
    };
    // Measure after the browser finishes scrolling the newly focused control into view.
    requestAnimationFrame(() => requestAnimationFrame(reveal));
  }

  return (
    <>
      <a href="#app-main" className="skip-link">
        {t('actionSkipToContent')}
      </a>

      {/* SINGLE MASTER CONTAINER */}
      <div className="app-shell">
      <div className="app-frame">

        {/* Header — mark + icon nav (desktop) */}
        <header className="app-header">
          <button
            type="button"
            className="app-header__brand"
            onClick={() => selectTab('record')}
            aria-label={t('appName')}
            title={t('appName')}
          >
            <AppBrandIcon size={28} className="app-header__logo-mark" />
          </button>

          {isDesktop ? (
            <>
              <DesktopHeaderNav tab={tab} navItems={navItems} onSelect={selectTab} label={t('navMain')} />
              <div className="app-header__actions">
                <button
                  type="button"
                  className={`app-header__privacy${privacyMode ? ' app-header__privacy--active' : ''}`}
                  aria-pressed={privacyMode}
                  aria-label={privacyMode ? t('privacyModeShow') : t('privacyModeHide')}
                  title={privacyMode ? t('privacyModeShow') : t('privacyModeHide')}
                  onClick={togglePrivacyMode}
                >
                  {privacyMode ? <EyeOff width={18} height={18} aria-hidden /> : <Eye width={18} height={18} aria-hidden />}
                </button>
                {/* Desktop "add" lives in the header: a floating button over a mouse-driven list
                    only ever covered rows and their ⋯ menus. */}
                <button
                  type="button"
                  className="fab-add app-header__add"
                  aria-label={t('navAdd')}
                  title={t('navAdd')}
                  onClick={() => setTxnOverlay({ type: 'add' })}
                >
                  <IconAdd width={20} height={20} strokeWidth={2.5} aria-hidden />
                  <span className="app-header__add-label" aria-hidden>{t('navAdd')}</span>
                </button>
              </div>
            </>
          ) : (
            <button
              type="button"
              className={`app-header__privacy${privacyMode ? ' app-header__privacy--active' : ''}`}
              aria-pressed={privacyMode}
              aria-label={privacyMode ? t('privacyModeShow') : t('privacyModeHide')}
              title={privacyMode ? t('privacyModeShow') : t('privacyModeHide')}
              onClick={togglePrivacyMode}
            >
              {privacyMode ? <EyeOff width={18} height={18} aria-hidden /> : <Eye width={18} height={18} aria-hidden />}
            </button>
          )}
        </header>

        <div className="queued-writes-status" role="status">
          {queuedWritesPending ? t(isFirestoreCachePersistent() ? 'queuedWritesPending' : 'queuedWritesKeepTabOpen') : null}
        </div>

        {!isOnline ? (
          <div className="offline-banner" role="status" aria-live="polite">
            <p className="offline-banner__text">{t('settingsSyncErrorNetwork')}</p>
            <button
              type="button"
              className="offline-banner__retry"
              onClick={() => preferencesSync.retry()}
            >
              {t('settingsSyncRetry')}
            </button>
          </div>
        ) : null}

        {showVerifyBanner ? (
          <div className="verify-banner" role="status" aria-live="polite">
            <p className="verify-banner__text">{t('authVerifyBanner')}</p>
            {verifyInfo ? <p className="verify-banner__info">{verifyInfo}</p> : null}
            <div className="verify-banner__actions">
              <button type="button" className="verify-banner__btn" disabled={verifyBusy} onClick={() => void resendVerification()}>
                {t('authVerifyResend')}
              </button>
              <button type="button" className="verify-banner__btn verify-banner__btn--primary" disabled={verifyBusy} onClick={() => void refreshVerification()}>
                {t('authVerifyRefresh')}
              </button>
              <button type="button" className="verify-banner__dismiss" disabled={verifyBusy} onClick={() => setVerifyDismissed(true)} aria-label={t('authVerifyDismiss')}>
                {t('authVerifyDismiss')}
              </button>
            </div>
          </div>
        ) : null}

        <UnsavedExpensesWarning onRetry={(unsaved) => setTxnOverlay({ type: 'retry', unsaved })} />
        <RecurringIssuesWarning />
        <BackupReminderNotice />
        <PwaUpdateBanner />

        {/* Main content */}
        <main id="app-main" className="app-shell__main" tabIndex={-1} onFocus={keepFocusedControlAboveDock}>
          {storageNotices}
          {APP_TABS.map((tabId) => {
            const active = tab === tabId;
            if (!visitedTabs.has(tabId) && !active) return null;
            return (
              <div
                key={tabId}
                className={`tab-panel ${active ? 'tab-panel--active tab-panel--animate-in' : 'hidden'}`}
                aria-hidden={!active}
                {...(!active ? { inert: true } : {})}
              >
                <Suspense
                  fallback={
                    <div className="tab-panel__loading" role="status" aria-busy="true" aria-live="polite">
                      <span className="sr-only">{t('loading')}</span>
                    </div>
                  }
                >
                  {tabContent[tabId]}
                </Suspense>
              </div>
            );
          })}
        </main>
      </div>

      {/* Bottom nav — mobile only (not mounted on desktop → not in tab order) */}
      {!isDesktop ? (
        <div className="mobile-dock" ref={mobileDockRef}>
          <nav
            className="bottom-nav-pill flex items-center gap-0.5 rounded-full p-1"
            aria-label={t('navMain')}
          >
            {navItems.map(({ id, label, Icon }) => {
              const active = tab === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => selectTab(id)}
                  aria-current={active ? 'page' : undefined}
                  title={label}
                  className={`bottom-nav-pill__item${active ? ' bottom-nav-pill__item--active' : ''}`}
                >
                  <Icon width={22} height={22} strokeWidth={active ? 2.25 : 1.85} aria-hidden />
                  {/* DW-1: the mobile dock had no hover state to reveal a tooltip, so its icons
                      were unlabelled for sighted users. The label is the accessible name now (no
                      separate aria-label), which keeps the screen-reader and visual names
                      identical. */}
                  <span className="bottom-nav-pill__label">{label}</span>
                </button>
              );
            })}
          </nav>
          <button
            type="button"
            className="fab-add flex items-center justify-center rounded-full transition-all duration-200 active:scale-90 hover:brightness-110 hover:-translate-y-0.5"
            aria-label={t('navAdd')}
            onClick={() => setTxnOverlay({ type: 'add' })}
          >
            <IconAdd width={22} height={22} strokeWidth={2.5} aria-hidden />
          </button>
        </div>
      ) : null}

      {txnOverlay ? (
        <Suspense
          fallback={
            <div className="overlay-loading" role="status" aria-busy="true" aria-live="polite">
              <span className="sr-only">{t('loading')}</span>
            </div>
          }
        >
          <AddTransactionView
            expenseId={txnOverlay.type === 'edit' ? txnOverlay.expenseId
              : txnOverlay.type === 'retry' ? txnOverlay.unsaved.change?.expenseId : undefined}
            unsaved={txnOverlay.type === 'retry' ? txnOverlay.unsaved : undefined}
            suspended={categoriesOpen}
            onClose={() => setTxnOverlay(null)}
            onSaved={() => setTxnOverlay(null)}
            onManageCategories={setCategoriesType}
          />
        </Suspense>
      ) : null}
      {categoriesType ? (
        <Suspense
          fallback={
            <div className="overlay-loading" role="status" aria-busy="true" aria-live="polite">
              <span className="sr-only">{t('loading')}</span>
            </div>
          }
        >
          <CategoriesView initialType={categoriesType} onClose={() => setCategoriesType(null)} />
        </Suspense>
      ) : null}

      <ToastHost />
      </div>
    </>
  );
}

function DesktopHeaderNav({
  tab,
  navItems,
  onSelect,
  label,
}: {
  tab: AppTab;
  navItems: { id: AppTab; label: string; Icon: typeof IconRecord }[];
  onSelect: (tab: AppTab) => void;
  label: string;
}) {
  const navRef = useCssProps<HTMLElement>({
    '--nav-i': Math.max(0, navItems.findIndex((item) => item.id === tab)),
  });

  return (
    <nav ref={navRef} className="app-header__nav" aria-label={label}>
      <span className="app-header__nav-thumb" aria-hidden />
      {navItems.map(({ id, label: itemLabel, Icon }) => {
        const active = tab === id;
        return (
          <button
            key={id}
            type="button"
            onClick={() => onSelect(id)}
            aria-current={active ? 'page' : undefined}
            aria-label={itemLabel}
            title={itemLabel}
            className={`app-header__nav-item${active ? ' app-header__nav-item--active' : ''}`}
          >
            <Icon width={20} height={20} className="app-header__nav-icon" aria-hidden />
            <span className="app-header__nav-label" aria-hidden>{itemLabel}</span>
          </button>
        );
      })}
    </nav>
  );
}
