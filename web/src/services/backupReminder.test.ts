import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearBackupReminder, isBackupDue, loadBackupReminder, recordBackupExported, snoozeBackupReminder,
} from './backupReminder';

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;

describe('isBackupDue', () => {
  // The same cases run on Android (BackupReminderTest.kt).
  it.each([
    ['a new account is left alone', null, 0, NOW - 29 * DAY, false],
    ['a month after sign-up', null, 0, NOW - 30 * DAY, true],
    ['an unknown sign-up date', null, 0, null, true],
    ['a recent backup', NOW - 29 * DAY, 0, NOW - 400 * DAY, false],
    ['a month after the last backup', NOW - 30 * DAY, 0, NOW - 400 * DAY, true],
    ['later was chosen', NOW - 90 * DAY, NOW + 1, NOW - 400 * DAY, false],
    ['later is over', NOW - 90 * DAY, NOW, NOW - 400 * DAY, true],
  ])('%s', (_name, exportedAt, snoozedUntil, createdAt, due) => {
    expect(isBackupDue({ exportedAt, snoozedUntil }, createdAt, NOW)).toBe(due);
  });
});

describe('what this browser remembers', () => {
  const stored: Record<string, string> = {};
  beforeEach(() => {
    for (const key of Object.keys(stored)) delete stored[key];
    (globalThis as unknown as { localStorage: unknown }).localStorage = {
      getItem: (key: string) => stored[key] ?? null,
      setItem: (key: string, value: string) => { stored[key] = value; },
      removeItem: (key: string) => { delete stored[key]; },
    };
  });

  it('keeps accounts apart and ends "later" with the next backup', () => {
    snoozeBackupReminder('a', NOW);
    recordBackupExported('b', NOW);
    expect(loadBackupReminder('a')).toEqual({ exportedAt: null, snoozedUntil: NOW + 7 * DAY });
    expect(loadBackupReminder('b')).toEqual({ exportedAt: NOW, snoozedUntil: 0 });
    recordBackupExported('a', NOW + DAY);
    expect(JSON.parse(stored['ausgegeben-backup-reminder:a']!)).toEqual({ exportedAt: NOW + DAY, snoozedUntil: 0 });

    expect(clearBackupReminder('a')).toBe(true);
    expect(loadBackupReminder('a').exportedAt).toBeNull();
    expect(Object.keys(stored)).toEqual(['ausgegeben-backup-reminder:b']);
  });

  it('treats unreadable data as no backup', () => {
    stored['ausgegeben-backup-reminder:c'] = 'null';
    stored['ausgegeben-backup-reminder:d'] = '{';
    expect(loadBackupReminder('c').exportedAt).toBeNull();
    expect(loadBackupReminder('d').exportedAt).toBeNull();
  });
});
