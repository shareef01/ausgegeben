import type { TranslationKey } from '@/i18n/en';
import { EmailNotVerifiedError } from '@/repositories/expenseRepository';
import { getFirebaseAuth } from '@/services/firebase';

/** firestore.rules refuses an `updatedAt` further ahead of the server than this. */
const MAX_CLOCK_LEAD_MS = 300_000;
const SERVER_TIME_TIMEOUT_MS = 5_000;

/** A new ID token carries the server's time, so no extra service is needed to ask for it. */
async function deviceClockRunsFast(): Promise<boolean> {
  const user = getFirebaseAuth()?.currentUser;
  if (!user) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const token = await Promise.race([
      user.getIdTokenResult(true),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), SERVER_TIME_TIMEOUT_MS); }),
    ]);
    return token !== null && Date.now() - Date.parse(token.issuedAtTime) > MAX_CLOCK_LEAD_MS;
  } catch {
    return false; // No server time, no claim about the clock.
  } finally {
    clearTimeout(timer);
  }
}

/** What to tell the user after a transaction could not be saved (SYNC-004). */
export async function saveProblemKey(error: unknown): Promise<TranslationKey> {
  if (error instanceof EmailNotVerifiedError) return 'authVerifyRequired';
  if (error instanceof Error && error.message === 'ACCOUNT_RESTORE_IN_PROGRESS') return 'errorRestoreRunning';
  // The rules give no reason for a refusal; a fast clock is the one the user can fix.
  const refused = typeof error === 'object' && error !== null && 'code' in error && error.code === 'permission-denied';
  return refused && await deviceClockRunsFast() ? 'errorClockFast' : 'errorSaveFailed';
}
