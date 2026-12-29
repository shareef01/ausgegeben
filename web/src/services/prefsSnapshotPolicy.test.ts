import { describe, expect, it } from 'vitest';
import {
  changedPreferenceFields,
  mergePreferences,
  mergeUnreadEdits,
  prefsSnapshotAction,
} from '@/services/prefsSnapshotPolicy';
import type { SyncedPreferences } from '@/models/types';

const remote: SyncedPreferences = {
  currency: 'EUR',
  locale: 'en',
  themeMode: 'system',
  onboardingComplete: true,
  dailyReminder: true,
  reminderHour: 19,
  reminderMinute: 0,
  analyticsPeriod: 'this_month',
  monthlyBudget: null,
  updatedAt: 1_000,
};

/**
 * Regression coverage for the onboarding race: a cache-only "document does not exist"
 * must never be treated as the server's answer, because acting on it wrote local
 * defaults (onboardingComplete: false) over a returning user's real preferences.
 */
describe('prefsSnapshotAction', () => {
  it('waits for the server when a cached snapshot reports no document', () => {
    expect(
      prefsSnapshotAction({ exists: false, fromCache: true, remote: null, localUpdatedAt: 0 }),
    ).toBe('await_server');
  });

  it('creates the document only when the server confirms it is missing', () => {
    expect(
      prefsSnapshotAction({ exists: false, fromCache: false, remote: null, localUpdatedAt: 0 }),
    ).toBe('create_remote');
  });

  it('applies a newer remote document', () => {
    expect(
      prefsSnapshotAction({ exists: true, fromCache: false, remote, localUpdatedAt: 999 }),
    ).toBe('apply_remote');
  });

  it('pushes local preferences only when they are newer', () => {
    expect(
      prefsSnapshotAction({ exists: true, fromCache: false, remote, localUpdatedAt: 1_001 }),
    ).toBe('push_local');
  });

  it('holds when clocks are equal', () => {
    expect(
      prefsSnapshotAction({ exists: true, fromCache: false, remote, localUpdatedAt: 1_000 }),
    ).toBe('hold');
  });

  it('marks an existing but unparseable document as unusable, never as missing', () => {
    expect(
      prefsSnapshotAction({ exists: true, fromCache: false, remote: null, localUpdatedAt: 0 }),
    ).toBe('unusable');
    // Even from cache: the document exists, so this must not become "create defaults".
    expect(
      prefsSnapshotAction({ exists: true, fromCache: true, remote: null, localUpdatedAt: 0 }),
    ).toBe('await_server');
  });

  it('previews a newer cached document, so a reload keeps preferences instantly', () => {
    expect(
      prefsSnapshotAction({ exists: true, fromCache: true, remote, localUpdatedAt: 0 }),
    ).toBe('preview_cached');
  });

  it('never pushes or settles on a cached document', () => {
    expect(
      prefsSnapshotAction({ exists: true, fromCache: true, remote, localUpdatedAt: 5_000 }),
    ).toBe('await_server');
  });
});

describe('mergeUnreadEdits', () => {
  const local: SyncedPreferences = {
    ...remote,
    currency: 'EUR',
    locale: 'en',
    themeMode: 'dark',
    monthlyBudget: null,
    onboardingComplete: false,
    updatedAt: 2_000,
  };
  const cloudPrefs: SyncedPreferences = { ...remote, currency: 'CHF', locale: 'de', monthlyBudget: 300 };

  it('lays only the edited fields over the remote document', () => {
    const merged = mergeUnreadEdits({ remote: cloudPrefs, local, edited: new Set(['themeMode']), now: 0 });
    expect(merged).toMatchObject({ currency: 'CHF', locale: 'de', monthlyBudget: 300, themeMode: 'dark' });
  });

  it('keeps onboarding completion one-way', () => {
    const merged = mergeUnreadEdits({
      remote: cloudPrefs,
      local,
      edited: new Set(['onboardingComplete']),
      now: 0,
    });
    expect(merged.onboardingComplete).toBe(true);
  });

  it('stamps the result newer than both inputs', () => {
    const merged = mergeUnreadEdits({ remote: cloudPrefs, local, edited: new Set(), now: 0 });
    expect(merged.updatedAt).toBeGreaterThan(local.updatedAt);
    expect(merged.updatedAt).toBeGreaterThan(cloudPrefs.updatedAt);
  });
});

describe('changedPreferenceFields', () => {
  it('lists only fields that differ', () => {
    expect(changedPreferenceFields({ ...remote, currency: 'USD' }, remote)).toEqual(['currency']);
    expect(changedPreferenceFields(remote, remote)).toEqual([]);
  });
});

/** SYNC-005. The same cases run on Android (PrefsLwwTest.kt). */
describe('mergePreferences', () => {
  const base: SyncedPreferences = {
    currency: 'EUR', locale: 'en', themeMode: 'light', onboardingComplete: true, dailyReminder: true,
    reminderHour: 19, reminderMinute: 0, analyticsPeriod: 'this_month', monthlyBudget: 500, updatedAt: 1_000,
  };
  const local = (changes: Partial<SyncedPreferences>) => ({ ...base, updatedAt: 3_000, ...changes });

  it('keeps changes to different settings, whichever is newer', () => {
    for (const updatedAt of [2_000, 4_000]) {
      expect(mergePreferences(base, local({ themeMode: 'dark' }), { ...base, monthlyBudget: 900, updatedAt }))
        .toEqual({ ...base, themeMode: 'dark', monthlyBudget: 900, updatedAt: Math.max(3_000, updatedAt + 1) });
    }
  });

  it('gives a setting changed on both sides to the newer one, and a tie to the account', () => {
    const remote = (updatedAt: number) => ({ ...base, monthlyBudget: 900, updatedAt });
    expect(mergePreferences(base, local({ monthlyBudget: null }), remote(2_000)).monthlyBudget).toBeNull();
    expect(mergePreferences(base, local({ monthlyBudget: null }), remote(3_000)).monthlyBudget).toBe(900);
    expect(mergePreferences(base, local({ monthlyBudget: null }), remote(4_000)).monthlyBudget).toBe(900);
  });

  it('takes a reminder time from one side only', () => {
    const merged = mergePreferences(base, local({ reminderMinute: 30 }), { ...base, reminderHour: 8, updatedAt: 2_000 });
    expect(merged).toMatchObject({ reminderHour: 19, reminderMinute: 30 });
  });

  it('returns the account document itself when there is nothing to add', () => {
    const remote = { ...base, currency: 'USD', updatedAt: 2_000 };
    expect(mergePreferences(base, local({}), remote)).toBe(remote);
    expect(mergePreferences(base, local({ currency: 'USD' }), remote)).toBe(remote);
  });

  it('never takes back a finished onboarding', () => {
    const open = { ...base, onboardingComplete: false };
    expect(mergePreferences(open, { ...open, onboardingComplete: true }, { ...open, updatedAt: 9_000 }))
      .toMatchObject({ onboardingComplete: true, updatedAt: 9_001 });
  });
});
