import {
  createUserWithEmailAndPassword,
  deleteUser,
  EmailAuthProvider,
  onAuthStateChanged,
  reauthenticateWithCredential,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signOut,
  type Auth,
  type User,
} from 'firebase/auth';
import {
  broadcastSessionInvalidated,
  getFirebaseAuth,
  isFirebaseConfigured,
  isPersistentAuthEnabled,
  onSessionInvalidatedBroadcast,
  readSessionInvalidation,
  setAuthPersistenceTarget,
  setPersistentAuthEnabled,
} from '@/services/firebase';
import { useAuthStore } from '@/services/authStore';
import { usePreferencesStore } from '@/services/preferencesStore';
import { LocalCleanupError, runLocalCleanup } from '@/services/localCleanup';
import { recurringRepository } from '@/services/recurringRepository';
import { forgetUnsavedExpenses, hasUnsavedExpenses } from '@/services/unsavedExpenses';
import { queuedWriteCount } from '@/services/queuedWrites';
import { beginCriticalOperation } from '@/services/staleBuild';
import { clearStoredDraft } from '@/utils/draftStorage';
import { TAB_PARAM } from '@/utils/tabHistory';

let unsubscribe: (() => void) | null = null;
let unsubscribeSessionInvalidated: (() => void) | null = null;
let unsubscribeResumeChecks: (() => void) | null = null;
let readyFallbackTimer: ReturnType<typeof setTimeout> | null = null;
let sessionObservedUid: string | null = null;
let sessionObservedAt = 0;

/**
 * Remove this tab's own Firebase Auth session without broadcasting again (AUTH-3).
 *
 * Under the default session-only persistence the originating tab's signOut() never
 * touches this tab's sessionStorage copy — sessionStorage is per-tab — so without an
 * explicit local signOut here, a reload of this tab would let onAuthStateChanged
 * restore the user out of storage that the initiating tab could not reach.
 *
 * The signOut must not re-broadcast (this handler would then run in every other tab,
 * which would broadcast again — an endless ping-pong between open tabs), and it must
 * preserve the Firestore queue. The original owner can still recover its writes.
 *
 * Firebase serializes initialization (including a still-in-flight session restore
 * from storage) and signOut() on one internal operations queue, so a broadcast that
 * arrives mid-initialization cannot be overridden by the restore completing after
 * this signOut — the signed-out state always wins.
 */
async function clearFirebaseAuthSessionLocally(): Promise<void> {
  const auth = getFirebaseAuth();
  if (!auth) return;
  await signOut(auth);
}

/**
 * React to another tab's sign-out/account deletion (AUTH-2). This mirrors the local
 * in-memory state signOut()/deleteAccount() set in the tab that initiated them, and —
 * unlike those initiating paths, which have already changed their own Auth state —
 * additionally removes this tab's underlying Firebase Auth session (AUTH-3). Setting
 * the auth store's user to null is what immediately stops further writes: every
 * repository write function reads the uid from this store first and refuses before
 * any Firestore call when it is absent, and the top-level app view unmounts the
 * signed-in UI (detaching its listeners) the same way it does for a same-tab sign-out.
 */
/**
 * Whether another tab's sign-out of `endingUid` ends this tab's session. A null uid
 * ("unknown account": an older build, or a sign-out with no session) applies everywhere,
 * as before. Otherwise only a tab signed in to that same account is affected: session-only
 * tabs each hold their own session, so a second account open beside it must stay signed in.
 */
export function sessionInvalidationApplies(endingUid: string | null, currentUid: string | null): boolean {
  return endingUid === null || currentUid === endingUid;
}

function handleSessionInvalidatedElsewhere(endingUid: string | null): void {
  const auth = getFirebaseAuth();
  const currentUid = auth?.currentUser?.uid ?? null;
  if (endingUid !== null && currentUid === null && auth) {
    // No user yet: this tab may still be restoring its own session, which could be the
    // account that just signed out. Decide once Auth has finished initializing; a tab
    // that is signed out, or signing in to another account, is left alone.
    void auth.authStateReady().then(
      () => {
        if (sessionInvalidationApplies(endingUid, auth.currentUser?.uid ?? null)) endSessionFromElsewhere();
      },
      () => {},
    );
    return;
  }
  if (!sessionInvalidationApplies(endingUid, currentUid)) return;
  endSessionFromElsewhere();
}

function endSessionFromElsewhere(): void {
  // Hold the sign-in form until this tab's own Firebase session is gone: a sign-in that
  // started before the local signOut ran would otherwise be signed straight out again.
  // Its own hold: if this tab is mid-sign-out itself, finishing here must not release that.
  const endingUid = getFirebaseAuth()?.currentUser?.uid ?? useAuthStore.getState().user?.uid ?? null;
  if (endingUid) recurringRepository.clearIssuesForOwner(endingUid);
  sessionObservedUid = null;
  sessionObservedAt = 0;
  const release = useAuthStore.getState().beginEndingSession();
  useAuthStore.getState().setUser(null);
  if (!clearStoredDraft(endingUid)) {
    console.warn('[auth] cross-tab invalidation could not clear the transaction draft');
  }
  usePreferencesStore.getState().resetPreferences();
  resetTabParamForNewSession();
  void clearFirebaseAuthSessionLocally().finally(release).catch((error) => {
    // Failure here leaves this tab's durable session copy behind (a reload could
    // restore it) — make that visible instead of silently ignoring it, matching how
    // broadcast-triggered cache clearing reports failures.
    console.warn('[auth] cross-tab invalidation could not clear this tab\u2019s Firebase Auth session', error);
  });
}

function checkSessionInvalidationOnResume(): void {
  const auth = getFirebaseAuth();
  const currentUid = auth?.currentUser?.uid ?? useAuthStore.getState().user?.uid ?? null;
  if (!currentUid || sessionObservedUid !== currentUid || sessionObservedAt <= 0) return;
  const invalidatedAt = readSessionInvalidation(currentUid);
  if (invalidatedAt !== null && invalidatedAt > sessionObservedAt) {
    endSessionFromElsewhere();
  }
}

function subscribeResumeInvalidationChecks(): () => void {
  const cleanups: Array<() => void> = [];
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    const onVisibility = () => {
      if (document.visibilityState === 'visible') checkSessionInvalidationOnResume();
    };
    document.addEventListener('visibilitychange', onVisibility);
    cleanups.push(() => document.removeEventListener('visibilitychange', onVisibility));
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    const onResume = () => checkSessionInvalidationOnResume();
    window.addEventListener('pageshow', onResume);
    window.addEventListener('focus', onResume);
    cleanups.push(() => {
      window.removeEventListener('pageshow', onResume);
      window.removeEventListener('focus', onResume);
    });
  }
  return () => {
    for (const fn of cleanups) fn();
  };
}

function markAuthReady(): void {
  if (readyFallbackTimer) {
    clearTimeout(readyFallbackTimer);
    readyFallbackTimer = null;
  }
  useAuthStore.getState().setReady(true);
}

export const authService = {
  startListener(): void {
    if (unsubscribe) return;
    const auth = getFirebaseAuth();
    if (!auth) {
      markAuthReady();
      return;
    }

    readyFallbackTimer = setTimeout(() => {
      if (!useAuthStore.getState().ready) {
        console.warn('[auth] Auth state listener timed out; continuing without blocking load');
        markAuthReady();
      }
    }, 12_000);

    unsubscribe = onAuthStateChanged(auth, (user) => {
      const { setUser } = useAuthStore.getState();
      if (user) {
        if (sessionObservedUid !== user.uid) {
          sessionObservedUid = user.uid;
          sessionObservedAt = Date.now();
        }
      } else {
        sessionObservedUid = null;
        sessionObservedAt = 0;
      }
      setUser(user);
      markAuthReady();

      if (!user) {
        useAuthStore.getState().setSyncError(null);
      }
    });
    unsubscribeSessionInvalidated ??= onSessionInvalidatedBroadcast(handleSessionInvalidatedElsewhere);
    unsubscribeResumeChecks ??= subscribeResumeInvalidationChecks();
  },

  stopListener(): void {
    unsubscribe?.();
    unsubscribe = null;
    unsubscribeSessionInvalidated?.();
    unsubscribeSessionInvalidated = null;
    unsubscribeResumeChecks?.();
    unsubscribeResumeChecks = null;
    sessionObservedUid = null;
    sessionObservedAt = 0;
    if (readyFallbackTimer) {
      clearTimeout(readyFallbackTimer);
      readyFallbackTimer = null;
    }
  },

  async signInWithEmail(email: string, password: string, rememberMe = false): Promise<void> {
    const auth = getFirebaseAuth();
    if (!auth) throw new Error('firebase_not_configured');
    await setAuthPersistenceTarget(auth, rememberMe);
    await signInWithEmailAndPassword(auth, email.trim(), password);
  },

  async signUpWithEmail(email: string, password: string, rememberMe = false): Promise<void> {
    const auth = getFirebaseAuth();
    if (!auth) throw new Error('firebase_not_configured');
    await setAuthPersistenceTarget(auth, rememberMe);
    const cred = await createUserWithEmailAndPassword(auth, email.trim(), password);
    await sendEmailVerification(cred.user);
  },

  async setPersistentAuth(enabled: boolean): Promise<void> {
    const auth = getFirebaseAuth();
    if (auth) {
      await setAuthPersistenceTarget(auth, enabled);
    } else {
      setPersistentAuthEnabled(enabled);
    }
  },

  isPersistentAuth(): boolean {
    return isPersistentAuthEnabled();
  },

  async sendPasswordResetEmail(email: string): Promise<void> {
    const auth = getFirebaseAuth();
    if (!auth) throw new Error('firebase_not_configured');
    await sendPasswordResetEmail(auth, email.trim());
  },

  async resendVerificationEmail(): Promise<void> {
    const auth = getFirebaseAuth();
    const user = auth?.currentUser;
    if (!user) throw new Error('not_signed_in');
    await sendEmailVerification(user);
  },

  /**
   * reload() refreshes profile fields but keeps the cached ID token, whose
   * email_verified claim Firestore rules read. Force a new token so writes
   * are accepted immediately after the user confirms their email.
   */
  async refreshUser(): Promise<void> {
    const auth = getFirebaseAuth();
    const user = auth?.currentUser;
    if (!user) return;
    await user.reload();
    await user.getIdToken(true);
    useAuthStore.getState().setUser(auth.currentUser);
  },

  async signOut(): Promise<void> {
    const auth = getFirebaseAuth();
    const uid = auth?.currentUser?.uid;
    // Only this account's writes: those of an account that was signed in here before cannot
    // sync during this session, and signing out leaves them where they are.
    if (uid && queuedWriteCount(uid) > 0) throw new Error('pending_sign_out_writes');
    // A refused transaction exists only on this device, so signing out would lose it.
    if (uid && await hasUnsavedExpenses(uid)) throw new Error('unsaved_sign_out_transactions');
    // Until the local wipe below has finished, App shows the loading screen rather than
    // the sign-in form (see AuthStore.endingSession).
    const release = useAuthStore.getState().beginEndingSession();
    const releaseCritical = beginCriticalOperation();
    try {
      await finishSignOut(auth, uid);
    } finally {
      releaseCritical();
      release();
    }
  },

  /** Spark-safe protocol: reauth, freeze writes, server-verified wipe, then Auth delete. */
  async deleteAccount(password: string): Promise<void> {
    const auth = getFirebaseAuth();
    const user = auth?.currentUser;
    if (!user?.email) throw new Error('not_signed_in');
    const releaseCritical = beginCriticalOperation();
    try {
      try {
        await reauthenticateWithCredential(
          user,
          EmailAuthProvider.credential(user.email, password),
        );
        // Firestore rules independently require this recent auth_time for the marker.
        await user.getIdToken(true);
      } catch (err: unknown) {
        const code = (err as { code?: string })?.code;
        // Firebase collapsed wrong-password into invalid-credential on newer projects.
        if (code === 'auth/wrong-password' || code === 'auth/invalid-credential') {
          throw new Error('wrong_password');
        }
        if (code === 'auth/too-many-requests') throw new Error('too_many_requests');
        throw err;
      }
      const { expenseRepository } = await import('@/repositories/expenseRepository');
      await expenseRepository.markAccountDeletionPending();
      await expenseRepository.deleteAllUserData();

      // Auth reports the signed-out user from inside deleteUser, before the local wipe:
      // keep the sign-in form back until that wipe is done (see AuthStore.endingSession).
      // App only gates on this once the user is gone, so a failed deletion still returns
      // to the signed-in Settings screen with its error.
      const release = useAuthStore.getState().beginEndingSession();
      try {
        await finishAccountDeletion(user);
      } finally {
        release();
      }
    } finally {
      releaseCritical();
    }
  },

  isAvailable(): boolean {
    return isFirebaseConfigured();
  },
};

/** The Firebase sign-out and local wipe of signOut, run while endingSession is set. */
async function finishSignOut(auth: Auth | null, uid: string | undefined): Promise<void> {
  if (auth) await signOut(auth);
  // Tell every other open tab this account signed out (AUTH-2) — session-only
  // persistence has no built-in cross-tab signal, so without this a tab that did not
  // itself sign out could keep rendering as authenticated and keep writing to
  // Firestore indefinitely. Sent before the local wipe, not after it: the wipe can take
  // up to its 20 s cache timeout, and a reload or close of this tab in that window used
  // to drop the broadcast entirely, leaving other tabs signed in (measured in
  // e2e/crossTabAccounts.spec.ts). The interrupted wipe itself resumes from its marker.
  // Scoped to this account: a different account in another tab stays signed in.
  broadcastSessionInvalidated(uid ?? '');
  // Every local step runs even if one fails; the cleanup result decides whether the
  // sign-out can be reported as clean. An empty uid is used only for the (defensive)
  // no-session path: the journal/onboarding steps are then no-ops, while the shared
  // caches and residual credentials are still cleared.
  if (uid) recurringRepository.clearIssuesForOwner(uid);
  sessionObservedUid = null;
  sessionObservedAt = 0;
  const cleanup = await runLocalCleanup({ uid: uid ?? '', mode: 'sign-out' });
  resetEndedSessionView(uid);
  if (!cleanup.complete) throw new LocalCleanupError(cleanup);
}

/** The Auth delete and local wipe of deleteAccount, run while endingSession is set. */
async function finishAccountDeletion(user: User): Promise<void> {
  try {
    await deleteUser(user);
  } catch (error) {
    // A response can be lost after Auth accepted deletion. Reload distinguishes that
    // from a retryable terminal-stage failure; the marker remains either way.
    try {
      await user.reload();
      throw new Error('deletion_incomplete', { cause: error });
    } catch (reloadError) {
      if ((reloadError as { code?: string })?.code !== 'auth/user-not-found') {
        if ((reloadError as Error)?.message === 'deletion_incomplete') throw reloadError;
        throw new Error('deletion_incomplete', { cause: error });
      }
    }
  }

  // See AUTH-2: tell every other open tab this account is gone — before the local wipe,
  // for the same reason as in finishSignOut.
  broadcastSessionInvalidated(user.uid);
  // Every local wipe is attempted even if another fails. The result is the only
  // evidence of whether residual financial data was actually removed; when it is
  // incomplete the caller shows a warning and a durable marker lets the next launch
  // finish the job, without needing the deleted account's credentials.
  recurringRepository.clearIssuesForOwner(user.uid);
  sessionObservedUid = null;
  sessionObservedAt = 0;
  const cleanup = await runLocalCleanup({ uid: user.uid, mode: 'delete-account' });
  resetEndedSessionView(user.uid);
  if (!cleanup.complete) throw new LocalCleanupError(cleanup);
}

function resetEndedSessionView(endingUid: string | undefined): void {
  if (endingUid) forgetUnsavedExpenses(endingUid);
  const current = useAuthStore.getState().user;
  if (current && current.uid !== endingUid) return;
  useAuthStore.getState().setUser(null);
  usePreferencesStore.getState().resetPreferences();
  resetTabParamForNewSession();
}

/**
 * Put the tab back to `record` in the URL after a session ends (UX-4).
 *
 * The shell mounts with the tab it finds in `?tab=`, so a sign-out on Settings used to hand that
 * tab to whoever signed in next on the same browser. Called from every path that ends a session:
 * sign-out, account deletion, and a sign-out or deletion broadcast from another tab. Guarded for non-browser environments, and a
 * no-op when the current URL does not name a tab at all.
 */
function resetTabParamForNewSession(): void {
  if (typeof window === 'undefined') return;
  const params = new URLSearchParams(window.location.search);
  if (!params.has(TAB_PARAM)) return;
  params.set(TAB_PARAM, 'record');
  const query = params.toString();
  window.history.replaceState(
    window.history.state,
    '',
    `${query ? `?${query}` : ''}${window.location.hash || ''}`,
  );
}
