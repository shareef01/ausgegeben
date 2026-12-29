import { create } from 'zustand';

/**
 * There is no server-side backup on the free plan, so the only way back from a lost account
 * or a wrong console action is a file the user exported (OPS-002). This remembers, per
 * account and only in this browser, when that last happened.
 */
export interface BackupReminder {
  exportedAt: number | null;
  /** "Later" was chosen: stay quiet until then. */
  snoozedUntil: number;
}

const DAY_MS = 86_400_000;
export const BACKUP_INTERVAL_MS = 30 * DAY_MS;
export const BACKUP_SNOOZE_MS = 7 * DAY_MS;
const NEVER: BackupReminder = { exportedAt: null, snoozedUntil: 0 };

/**
 * A month after the last backup or, without one, after the account was created. An unknown
 * creation time counts as long ago. Same as isBackupDue in BackupReminder.kt.
 */
export function isBackupDue(reminder: BackupReminder, accountCreatedAt: number | null, now: number): boolean {
  return now >= reminder.snoozedUntil && now - (reminder.exportedAt ?? accountCreatedAt ?? 0) >= BACKUP_INTERVAL_MS;
}

const storageKey = (uid: string) => `ausgegeben-backup-reminder:${uid}`;

function read(uid: string): BackupReminder {
  try {
    const stored = JSON.parse(localStorage.getItem(storageKey(uid)) ?? '{}') as Partial<BackupReminder> | null;
    return {
      exportedAt: typeof stored?.exportedAt === 'number' ? stored.exportedAt : null,
      snoozedUntil: typeof stored?.snoozedUntil === 'number' ? stored.snoozedUntil : 0,
    };
  } catch {
    return NEVER;
  }
}

const useStore = create<Record<string, BackupReminder>>()(() => ({}));

export function loadBackupReminder(uid: string): BackupReminder {
  const reminder = useStore.getState()[uid] ?? read(uid);
  useStore.setState({ [uid]: reminder });
  return reminder;
}

function save(uid: string, change: Partial<BackupReminder>): void {
  const reminder = { ...loadBackupReminder(uid), ...change };
  useStore.setState({ [uid]: reminder });
  try {
    localStorage.setItem(storageKey(uid), JSON.stringify(reminder));
  } catch {
    // Storage disabled: remembered until the page is closed.
  }
}

export const recordBackupExported = (uid: string, now = Date.now()) => save(uid, { exportedAt: now, snoozedUntil: 0 });
export const snoozeBackupReminder = (uid: string, now = Date.now()) => save(uid, { snoozedUntil: now + BACKUP_SNOOZE_MS });

/** Null until [loadBackupReminder] has run for this account. */
export const useBackupReminder = (uid: string | undefined): BackupReminder | null =>
  useStore((state) => (uid ? state[uid] ?? null : null));

/** Only for account deletion: signing out must not make the app forget the last backup. */
export function clearBackupReminder(uid: string): boolean {
  useStore.setState({ [uid]: NEVER });
  try {
    localStorage.removeItem(storageKey(uid));
    return true;
  } catch {
    return false;
  }
}
