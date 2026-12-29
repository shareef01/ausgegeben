import { prefsLwwAction } from '@/services/prefsLww';
import type { SyncedPreferences } from '@/models/types';

export type PrefsSnapshotAction =
  /** Not authoritative yet — keep listening. */
  | 'await_server'
  /** Server confirms the document is absent: create it from local preferences. */
  | 'create_remote'
  /** Remote is newer: adopt it. */
  | 'apply_remote'
  /** Local is newer: push it. */
  | 'push_local'
  /** Nothing to do. */
  | 'hold'
  /** The document exists but cannot be understood (legacy/corrupt). */
  | 'unusable'
  /**
   * A cached copy newer than local: show it for theme/locale while waiting, but it is
   * not the server's answer — nothing is written or settled on it.
   */
  | 'preview_cached';

/**
 * What to do with one preferences snapshot.
 *
 * The race this exists for: Firestore delivers a cached snapshot before the server
 * answers. A cache that has never seen the document reports `exists === false`, which
 * the sync loop used to treat as "no preferences yet" — it immediately wrote local
 * *defaults* (`onboardingComplete: false`, default currency/locale/budget) and marked
 * preferences ready. That both re-entered onboarding for returning accounts and risked
 * clobbering real cloud preferences with defaults. A missing document is only proof
 * once it comes from the server (`fromCache === false`).
 *
 * A document that exists but cannot be parsed (legacy/incomplete) is not a licence to
 * overwrite either: `unusable` is treated as an authoritative "preferences exist", so
 * the gate neither re-onboards that account nor sits in the recovery screen forever.
 *
 * The same holds for a cached document that *does* exist: it can be arbitrarily stale,
 * so settling the gate or running last-write-wins against it would decide onboarding
 * and push local values based on old data. It is only previewed.
 */
export function prefsSnapshotAction(params: {
  exists: boolean;
  fromCache: boolean;
  remote: SyncedPreferences | null;
  localUpdatedAt: number;
}): PrefsSnapshotAction {
  const { exists, fromCache, remote, localUpdatedAt } = params;
  if (!exists) return fromCache ? 'await_server' : 'create_remote';
  if (fromCache) {
    return remote && remote.updatedAt > localUpdatedAt ? 'preview_cached' : 'await_server';
  }
  if (!remote) return 'unusable';
  return prefsLwwAction(remote.updatedAt, localUpdatedAt);
}

/** Synced fields a user can change; `updatedAt` is bookkeeping, not a setting. */
export type SyncedPreferenceField = Exclude<keyof SyncedPreferences, 'updatedAt'>;

export const SYNCED_PREFERENCE_FIELDS: readonly SyncedPreferenceField[] = [
  'currency',
  'locale',
  'themeMode',
  'onboardingComplete',
  'dailyReminder',
  'reminderHour',
  'reminderMinute',
  'analyticsPeriod',
  'monthlyBudget',
];

/** Which synced fields differ between two preference states. */
export function changedPreferenceFields(
  next: Pick<SyncedPreferences, SyncedPreferenceField>,
  prev: Pick<SyncedPreferences, SyncedPreferenceField>,
): SyncedPreferenceField[] {
  return SYNCED_PREFERENCE_FIELDS.filter((field) => next[field] !== prev[field]);
}

/**
 * Combine the first server read with settings the user changed before it arrived.
 *
 * Last-write-wins is wrong for that first read: local holds defaults for everything
 * the user did *not* touch, but carries a fresh timestamp, so "local is newer" would
 * push those defaults over the real cloud preferences. Instead the remote document is
 * the base and only the fields actually edited on this device are laid over it.
 * Onboarding completion stays one-way, matching applySyncedPreferences.
 *
 * The result is stamped newer than both inputs so it wins the next comparison and is
 * written back.
 */
export function mergeUnreadEdits(params: {
  remote: SyncedPreferences;
  local: SyncedPreferences;
  edited: ReadonlySet<SyncedPreferenceField>;
  now: number;
}): SyncedPreferences {
  const { remote, local, edited, now } = params;
  const merged: SyncedPreferences = { ...remote };
  for (const field of edited) {
    (merged as Record<SyncedPreferenceField, unknown>)[field] = local[field];
  }
  merged.onboardingComplete = remote.onboardingComplete || local.onboardingComplete;
  merged.updatedAt = Math.max(now, remote.updatedAt + 1, local.updatedAt + 1);
  return merged;
}

/** Settings changed together in one step; taking half of each device's time makes a third. */
const PREFERENCE_GROUPS: readonly (readonly SyncedPreferenceField[])[] = [
  ['currency'], ['locale'], ['themeMode'], ['dailyReminder'],
  ['reminderHour', 'reminderMinute'], ['analyticsPeriod'], ['monthlyBudget'],
];

/**
 * Settings after this device's changes meet the account's document (SYNC-005).
 *
 * `base` is the document as this device last saw it. A setting only one side has changed
 * since then keeps that change; if both changed it, the newer side wins. Sending the whole
 * document instead let an offline theme change put an old budget or currency back.
 *
 * Returns `remote` itself when this device has nothing to add. Same as mergePreferences in
 * PrefsLww.kt.
 */
export function mergePreferences(
  base: SyncedPreferences,
  local: SyncedPreferences,
  remote: SyncedPreferences,
): SyncedPreferences {
  const merged: SyncedPreferences = { ...remote };
  for (const group of PREFERENCE_GROUPS) {
    const changedHere = group.some((field) => local[field] !== base[field]);
    const changedThere = group.some((field) => remote[field] !== base[field]);
    if (!changedHere || (changedThere && remote.updatedAt >= local.updatedAt)) continue;
    for (const field of group) (merged as Record<SyncedPreferenceField, unknown>)[field] = local[field];
  }
  // One-way, matching applySyncedPreferences.
  merged.onboardingComplete = remote.onboardingComplete || local.onboardingComplete;
  if (changedPreferenceFields(merged, remote).length === 0) return remote;
  merged.updatedAt = Math.max(local.updatedAt, remote.updatedAt + 1);
  return merged;
}

/**
 * `base` after writes whose outcome this device never learned, because the connection or the
 * session ended first. Where the account holds a value sent from here, that write arrived:
 * later changes are measured against it. Otherwise switching the setting back would look like
 * no change and be lost. Same as settleBase in PrefsLww.kt.
 */
export function settleBase(
  base: SyncedPreferences,
  sent: readonly SyncedPreferences[],
  remote: SyncedPreferences,
): SyncedPreferences {
  const settled: SyncedPreferences = { ...base };
  for (const group of PREFERENCE_GROUPS) {
    if (!sent.some((write) => group.every((field) => write[field] === remote[field]))) continue;
    for (const field of group) (settled as Record<SyncedPreferenceField, unknown>)[field] = remote[field];
  }
  return settled;
}
