import { doc, onSnapshot, runTransaction, type Unsubscribe } from 'firebase/firestore';
import { getFirebaseAuth, getFirebaseFirestore } from '@/services/firebase';
import { usePreferencesStore } from '@/services/preferencesStore';
import { useAuthStore } from '@/services/authStore';
import type { AppPreferences, SyncedPreferences, ThemeMode } from '@/models/types';
import { normalizeAnalyticsPeriodKey } from '@/utils/periodUtils';
import { fromMinorUnits, toMinorUnits } from '@/utils/money';
import {
  changedPreferenceFields,
  mergePreferences,
  mergeUnreadEdits,
  prefsSnapshotAction,
  settleBase,
  type SyncedPreferenceField,
} from '@/services/prefsSnapshotPolicy';
import {
  isNewlyCreatedAccount,
  isPreferencesSettled,
  nextPreferencesStatus,
  type PreferencesStatusEvent,
} from '@/services/prefsLoadState';
import { PREFERENCES_DOC, SETTINGS_COLLECTION } from '@/repositories/firestorePaths';

export const PREFS_SYNC_ERROR_PERMISSION = 'permission';
export const PREFS_SYNC_ERROR_NETWORK = 'network';
export const PREFS_SYNC_ERROR_GENERIC = 'generic';

const PREFS_READY_TIMEOUT_MS = 8_000;
/** More writes than this without a single answer are not worth remembering. */
const MAX_SENT = 5;

const VALID_LOCALES = new Set(['en', 'de']);
const VALID_CURRENCIES = new Set(['EUR', 'USD', 'GBP', 'CHF']);
const VALID_THEMES = new Set<ThemeMode>([
  'light',
  'dark',
  'system',
  'amoled',
  'midnight',
  'ocean',
  'forest',
  'sunset',
  'lavender',
  'soft_light',
]);

const ANALYTICS_PERIOD_RE = /^(all_time|this_month|last_month|month:\d{4}-(0[1-9]|1[0-2]))$/;

let snapUnsub: Unsubscribe | null = null;
let storeUnsub: (() => void) | null = null;
let readyTimeout: ReturnType<typeof setTimeout> | null = null;
let activeUid: string | null = null;
let suppressPush = false;
let lastWrittenAt = 0;
let pushInFlight: Promise<void> | null = null;
/** A setting changed while a write was under way. */
let pushAgain = false;
/** The latest document that arrived while a write was under way. */
let heldSnapshot: SyncedPreferences | null = null;
/**
 * Whether the cloud document has been read for this session. Until then, local values
 * must never be pushed (they may just be defaults): see writeRemote.
 */
let authoritativeRead = false;
/** The account's document as last read or written here: what local changes are measured against. */
let base: SyncedPreferences | null = null;
/** Settings sent from here whose outcome is not known; see settleBase. */
let sent: SyncedPreferences[] = [];
/** Settings the user changed before `authoritativeRead`; merged on the first read. */
let unreadEdits = new Set<SyncedPreferenceField>();
/**
 * Bumped by every stop(). A transaction outlives the listener that started it, so its
 * callbacks compare the generation they started in before touching shared state: after
 * an account switch the store belongs to someone else, and applying the previous
 * account's winner (budget, currency) or its "no document" answer there would show one
 * account's preferences to another, settle the other's gate, and could be pushed onto
 * the other's document by last-write-wins.
 */
let sessionGeneration = 0;

function prefsRef(uid: string) {
  return doc(getFirebaseFirestore()!, 'users', uid, SETTINGS_COLLECTION, PREFERENCES_DOC);
}

function canWritePreferences(): boolean {
  return getFirebaseAuth()?.currentUser?.emailVerified === true;
}

function validAnalyticsPeriod(value: string): boolean {
  return ANALYTICS_PERIOD_RE.test(value);
}

/**
 * Ensure payload matches firestore.rules validPreferences (post-audit allowlists).
 *
 * themeMode and locale are clamped here as well as in parseRemote. They used to be
 * validated inbound only, so a bad local value could not be corrected on its way
 * out — the write just failed validation and surfaced as a permission-denied sync
 * error, with no indication of which field was at fault. Both directions now agree.
 */
export function sanitizeSyncedPreferences(prefs: SyncedPreferences): SyncedPreferences {
  const currency = VALID_CURRENCIES.has(prefs.currency) ? prefs.currency : 'EUR';
  const locale = VALID_LOCALES.has(prefs.locale) ? prefs.locale : 'en';
  const themeMode = VALID_THEMES.has(prefs.themeMode) ? prefs.themeMode : 'system';
  const normalizedPeriod = normalizeAnalyticsPeriodKey(prefs.analyticsPeriod);
  const analyticsPeriod = validAnalyticsPeriod(normalizedPeriod)
    ? normalizedPeriod
    : validAnalyticsPeriod(prefs.analyticsPeriod)
      ? prefs.analyticsPeriod
      : 'this_month';
  const updatedAt = prefs.updatedAt > 0 ? prefs.updatedAt : Date.now();
  return {
    ...prefs,
    currency,
    locale,
    themeMode,
    analyticsPeriod,
    updatedAt,
    reminderHour: Math.min(23, Math.max(0, prefs.reminderHour)),
    reminderMinute: Math.min(59, Math.max(0, prefs.reminderMinute)),
    // Rules reject a changed sub-cent budget; rounding also normalizes a legacy value.
    monthlyBudget:
      prefs.monthlyBudget != null && prefs.monthlyBudget > 0
        ? fromMinorUnits(toMinorUnits(prefs.monthlyBudget))
        : null,
  };
}

export function toSyncedPreferences(state: AppPreferences): SyncedPreferences {
  return sanitizeSyncedPreferences({
    currency: state.currency,
    locale: state.locale,
    themeMode: state.themeMode,
    onboardingComplete: state.onboardingComplete,
    dailyReminder: state.dailyReminder,
    reminderHour: state.reminderHour,
    reminderMinute: state.reminderMinute,
    analyticsPeriod: state.analyticsPeriod,
    monthlyBudget: state.monthlyBudget,
    updatedAt: state.preferencesUpdatedAt,
  });
}

function parseRemote(raw: Record<string, unknown>): SyncedPreferences | null {
  const updatedAt = typeof raw.updatedAt === 'number' ? raw.updatedAt : 0;
  const locale = raw.locale;
  const themeMode = raw.themeMode;
  if (typeof locale !== 'string' || !VALID_LOCALES.has(locale)) return null;
  if (typeof themeMode !== 'string' || !VALID_THEMES.has(themeMode as ThemeMode)) return null;

  // Match Android: a non-positive budget means "no budget set"
  const monthlyBudget =
    typeof raw.monthlyBudget === 'number' && raw.monthlyBudget > 0 ? raw.monthlyBudget : null;
  // Existing cloud prefs docs predate this field — treat missing as already onboarded.
  const onboardingComplete =
    typeof raw.onboardingComplete === 'boolean' ? raw.onboardingComplete : true;

  return sanitizeSyncedPreferences({
    currency: typeof raw.currency === 'string' && raw.currency ? raw.currency : 'EUR',
    locale: locale as 'en' | 'de',
    themeMode: themeMode as ThemeMode,
    onboardingComplete,
    dailyReminder: typeof raw.dailyReminder === 'boolean' ? raw.dailyReminder : true,
    reminderHour: typeof raw.reminderHour === 'number' ? Math.min(23, Math.max(0, raw.reminderHour)) : 19,
    reminderMinute: typeof raw.reminderMinute === 'number' ? Math.min(59, Math.max(0, raw.reminderMinute)) : 0,
    analyticsPeriod: typeof raw.analyticsPeriod === 'string' ? raw.analyticsPeriod : 'this_month',
    monthlyBudget,
    updatedAt,
  });
}

function settlePreferences(event: PreferencesStatusEvent): void {
  if (readyTimeout) {
    clearTimeout(readyTimeout);
    readyTimeout = null;
  }
  const store = usePreferencesStore.getState();
  store.setPreferencesStatus(nextPreferencesStatus(store.preferencesStatus, event));
}

/** Write this device's settings to the account, or join the write that is under way. */
function writeRemote(uid: string): Promise<void> {
  if (pushInFlight) {
    // One at a time: a change made now is measured against the outcome of this write.
    // Otherwise switching a setting and straight back would look like no change at all.
    pushAgain = true;
    return pushInFlight;
  }
  const generation = sessionGeneration;
  const current = () => generation === sessionGeneration && activeUid === uid;
  const inFlight = pushOnce(uid, current).finally(() => {
    if (pushInFlight !== inFlight) return;
    pushInFlight = null;
    if (!current()) return;
    const held = heldSnapshot;
    const unsent = held && base ? adoptRemote(held) : false;
    const again = pushAgain || unsent;
    heldSnapshot = null;
    pushAgain = false;
    if (again) void writeRemote(uid);
  });
  pushInFlight = inFlight;
  return inFlight;
}

async function pushOnce(uid: string, current: () => boolean): Promise<void> {
  const fs = getFirebaseFirestore();
  if (!fs) return;
  // Rules require email_verified — keep local-only until the user confirms.
  if (!canWritePreferences()) return;
  // Never write before the cloud document has actually been read. Without this, a user
  // who chose "continue with this device" (or whose first snapshot timed out) would push
  // local defaults over real preferences on their next settings change, because their
  // fresh timestamp wins the last-write-wins comparison.
  if (!authoritativeRead) return;

  const payload = toSyncedPreferences(usePreferencesStore.getState());
  const sentBase = base;
  try {
    const winner = await runTransaction(fs, async (transaction) => {
      const ref = prefsRef(uid);
      const snapshot = await transaction.get(ref);
      const rawData = snapshot.exists() ? (snapshot.data() as Record<string, unknown>) : null;
      const remote = rawData ? parseRemote(rawData) : null;
      // Firestore retries this callback if another device commits between the read and the
      // write, so the merge always starts from the document it replaces.
      if (remote && sentBase) {
        const merged = mergePreferences(settleBase(sentBase, sent, remote), payload, remote);
        if (merged !== remote) {
          if (current()) sent = [...sent.filter((write) => write !== payload), payload].slice(-MAX_SENT);
          transaction.set(ref, merged, { merge: true });
        }
        return merged;
      }
      // Never synced here: strict first-writer-wins, so stale payloads cannot win.
      if (remote && remote.updatedAt >= payload.updatedAt) {
        return remote;
      }
      // Forward-compatibility guard: if a newer client wrote an unrecognized enum value
      // (causing parseRemote() to return null) with a newer/equal timestamp, do not clobber it.
      if (!remote && rawData && typeof rawData.updatedAt === 'number' && rawData.updatedAt >= payload.updatedAt) {
        return null;
      }
      transaction.set(ref, payload, { merge: true });
      return payload;
    });
    if (!current()) return;
    if (!winner) lastWrittenAt = payload.updatedAt;
    // Measured against what was sent: only a later change is still to be written.
    else if (adoptRemote(winner, payload)) pushAgain = true;
    useAuthStore.getState().setSyncError(null);
  } catch (err: unknown) {
    console.warn('[prefs] failed to write preferences', err);
    if (current()) useAuthStore.getState().setSyncError(classifyPrefsError(err));
  }
}

function applyRemote(remote: SyncedPreferences): void {
  suppressPush = true;
  usePreferencesStore.getState().applySyncedPreferences(remote);
  lastWrittenAt = remote.updatedAt;
  suppressPush = false;
}

/**
 * Take over the account's document without losing changes made here after `written`, the
 * settings a finished write sent, or else since the document was last seen here. Returns
 * whether some of those changes still have to be written.
 */
function adoptRemote(remote: SyncedPreferences, written?: SyncedPreferences): boolean {
  // Snapshots held during a write can be older than its result; every revision is higher.
  if (base && remote.updatedAt < base.updatedAt) return false;
  const since = written ?? settleBase(base ?? remote, sent, remote);
  const merged = mergePreferences(since, toSyncedPreferences(usePreferencesStore.getState()), remote);
  base = remote;
  // A snapshot older than a write says nothing about it; the result of a later write does.
  sent = written ? [] : sent.filter((write) => write.updatedAt > remote.updatedAt);
  applyRemote(merged);
  lastWrittenAt = remote.updatedAt;
  return merged !== remote;
}

function classifyPrefsError(err: unknown): string {
  const code = (err as { code?: string })?.code ?? '';
  if (code === 'permission-denied') return PREFS_SYNC_ERROR_PERMISSION;
  if (code === 'unavailable' || code === 'deadline-exceeded') return PREFS_SYNC_ERROR_NETWORK;
  return PREFS_SYNC_ERROR_GENERIC;
}

export const preferencesSync = {
  start(uid: string): void {
    if (activeUid === uid && snapUnsub) return;
    this.stop();
    activeUid = uid;
    authoritativeRead = false;
    useAuthStore.getState().setSyncError(null);
    // Also detects an account switch that never emitted a signed-out state.
    usePreferencesStore.getState().beginPreferencesForUser(uid);
    readyTimeout = setTimeout(() => {
      // No authoritative answer in time: surface a recovery state (retry / continue
      // offline) instead of silently deciding with local defaults. A brand-new account
      // must not skip onboarding just because the network was slow.
      if (!isPreferencesSettled(usePreferencesStore.getState().preferencesStatus)) {
        console.warn('[prefs] snapshot timed out; offering recovery');
      }
      settlePreferences('timeout');
    }, PREFS_READY_TIMEOUT_MS);
    if (!getFirebaseFirestore()) {
      // No Firestore configured at all: there is nothing to load from, so the local
      // preferences are the only source of truth for this build.
      usePreferencesStore.setState({ onboardingKnown: true });
      settlePreferences('missing');
      return;
    }

    snapUnsub = onSnapshot(
      prefsRef(uid),
      // Without this, a server copy identical to the cache is a metadata-only change
      // that is never delivered, and the gate waits on `fromCache: false` until timeout.
      { includeMetadataChanges: true },
      (snap) => {
        useAuthStore.getState().setSyncError(null);
        const local = usePreferencesStore.getState();
        const localAt = local.preferencesUpdatedAt;

        const remote = snap.exists()
          ? parseRemote(snap.data() as Record<string, unknown>)
          : null;
        const action = prefsSnapshotAction({
          exists: snap.exists(),
          fromCache: snap.metadata.fromCache,
          remote,
          localUpdatedAt: localAt,
        });

        if (action === 'await_server') {
          // Cache-only "not found" is not the server's answer. Writing defaults here
          // used to overwrite real preferences and re-show onboarding on reload.
          return;
        }
        if (action === 'preview_cached' && remote) {
          if (base) return; // Newer than the cache, and may hold changes still to be sent.
          // Show cached preferences (theme, locale) right away, but keep waiting: the
          // gate, unread-edit merge and any push all wait for the server copy. Its
          // onboarding answer still counts as known, which is better than nothing if
          // the user later continues offline.
          applyRemote(remote);
          return;
        }
        if (action === 'create_remote') {
          authoritativeRead = true;
          // The local values, edits included, become the document.
          unreadEdits = new Set();
          const generation = sessionGeneration;
          void writeRemote(uid).finally(() => {
            // Signed out (or switched account) while the document was being created:
            // this answer belongs to the previous session, not to whoever is active now.
            if (generation !== sessionGeneration) return;
            // The server answered "no document". This account's local value is now the
            // authoritative one — including the "onboarding not completed" default a
            // brand-new account should see. Marking it known keeps the gate's rule
            // (unknown must never show onboarding) intact.
            usePreferencesStore.setState({ onboardingKnown: true });
            settlePreferences('missing');
          });
          return;
        }
        if (action === 'unusable') {
          // The document exists but cannot be understood. Treat existing preferences as
          // authority: mark completion as well as "known", so a legacy account is
          // neither re-onboarded nor stuck in recovery. setState (not an action) leaves
          // the timestamp untouched, so nothing is written over that document.
          usePreferencesStore.setState({ onboardingKnown: true, onboardingComplete: true });
          authoritativeRead = true;
          unreadEdits = new Set();
          base = null;
          settlePreferences('loaded');
          return;
        }
        const firstRead = !authoritativeRead;
        authoritativeRead = true;
        if (remote && pushInFlight) {
          heldSnapshot = remote;
        } else if (remote && base) {
          if (adoptRemote(remote)) void writeRemote(uid);
        } else if (firstRead && remote && unreadEdits.size > 0) {
          // Settings were changed before the cloud document was read (recovery
          // "continue with this device", or a change during a slow first load). Plain
          // last-write-wins would push this device's defaults over everything else;
          // keep the remote document and lay only the edited fields over it.
          const merged = mergeUnreadEdits({
            remote,
            local: toSyncedPreferences(local),
            edited: unreadEdits,
            now: Date.now(),
          });
          unreadEdits = new Set();
          base = remote;
          applyRemote(merged);
          void writeRemote(uid);
        } else if (action === 'push_local') {
          void writeRemote(uid);
        } else if (remote) {
          base = remote;
          applyRemote(remote);
        }
        unreadEdits = new Set();
        if (remote && action !== 'apply_remote') {
          // The document was read even when local won the comparison, so its onboarding
          // answer is known. Without this, push_local/hold left the gate on "unknown",
          // which renders the app and skipped onboarding for an incomplete account.
          usePreferencesStore.setState((state) => ({
            onboardingKnown: true,
            onboardingComplete: state.onboardingComplete || remote.onboardingComplete,
          }));
        }

        settlePreferences('loaded');
      },
      (err) => {
        console.warn('[prefs] sync listener error', err);
        useAuthStore.getState().setSyncError(classifyPrefsError(err));
        settlePreferences('listener-error');
      },
    );

    storeUnsub = usePreferencesStore.subscribe((state, prev) => {
      if (suppressPush || !activeUid) return;
      if (state.preferencesUpdatedAt === prev.preferencesUpdatedAt) return;
      if (!authoritativeRead) {
        // writeRemote would drop this; remember which settings the user touched so the
        // first server read can keep them without adopting this device's defaults.
        for (const field of changedPreferenceFields(state, prev)) unreadEdits.add(field);
        return;
      }
      if (state.preferencesUpdatedAt <= lastWrittenAt) return;
      void writeRemote(activeUid);
    });
  },

  retry(): void {
    const uid = activeUid ?? useAuthStore.getState().user?.uid;
    if (!uid) return;
    useAuthStore.getState().setSyncError(null);
    // Same account, same unread edits: a retry must not forget what the user changed.
    const pendingEdits = unreadEdits;
    const sameAccount = activeUid === uid;
    const synced = sameAccount ? base : null;
    const unanswered = sameAccount ? sent : [];
    this.stop();
    this.start(uid);
    unreadEdits = pendingEdits;
    base = synced;
    sent = unanswered;
  },

  /**
   * The recovery screen's "continue with this device": render with local preferences
   * while the listener keeps waiting for the server.
   *
   * Onboarding stays gated on a known answer, so a returning account is never
   * re-onboarded. The exception is an account that has never signed in again since it
   * was created: it cannot have finished onboarding anywhere else, and without this it
   * would skip onboarding entirely on a slow first connection.
   */
  continueWithLocal(): void {
    const store = usePreferencesStore.getState();
    if (!store.onboardingKnown) {
      const metadata = getFirebaseAuth()?.currentUser?.metadata;
      if (isNewlyCreatedAccount(metadata?.creationTime, metadata?.lastSignInTime)) {
        usePreferencesStore.setState({ onboardingKnown: true });
      }
    }
    usePreferencesStore.getState().setPreferencesStatus('loaded');
  },

  stop(): void {
    sessionGeneration++;
    snapUnsub?.();
    snapUnsub = null;
    storeUnsub?.();
    storeUnsub = null;
    if (readyTimeout) {
      clearTimeout(readyTimeout);
      readyTimeout = null;
    }
    activeUid = null;
    suppressPush = false;
    lastWrittenAt = 0;
    pushInFlight = null;
    pushAgain = false;
    heldSnapshot = null;
    authoritativeRead = false;
    unreadEdits = new Set();
    base = null;
    sent = [];
    usePreferencesStore.getState().endPreferences();
  },
};
