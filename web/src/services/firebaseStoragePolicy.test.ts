import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getHistoryStorageConsent,
  isPersistentStorageEnabled,
  PERSISTENT_STORAGE_KEY,
  resetFirebaseAuthForTests,
  resetPersistentStorageEnabled,
  setPersistentStorageEnabled,
} from './firebase';

describe('trusted-device storage policy', () => {
  const values = new Map<string, string>();

  beforeEach(() => {
    values.clear();
    resetFirebaseAuthForTests({ currentUser: { uid: 'test-owner' } } as import('firebase/auth').Auth);
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    });
  });

  afterEach(() => { resetFirebaseAuthForTests(); vi.unstubAllGlobals(); });

  it('defaults financial persistence off', () => {
    expect(isPersistentStorageEnabled()).toBe(false);
  });

  it('persists explicit trusted-device consent and can revoke it', async () => {
    await setPersistentStorageEnabled(true);
    expect(isPersistentStorageEnabled()).toBe(true);
    await setPersistentStorageEnabled(false);
    expect(isPersistentStorageEnabled()).toBe(false);
  });

  // AUTH-1: a device-wide flag that survives sign-out silently opts the next account
  // into durable, on-disk Firestore caching without their consent.
  it('resetPersistentStorageEnabled clears the preference (best-effort)', async () => {
    await setPersistentStorageEnabled(true);
    expect(isPersistentStorageEnabled()).toBe(true);

    resetPersistentStorageEnabled();

    expect(isPersistentStorageEnabled()).toBe(false);
  });

  it('requires explicit consent when owner or token is missing', async () => {
    values.set(PERSISTENT_STORAGE_KEY, 'true');
    values.set('ausgegeben-trusted-device-owner', 'test-owner');
    expect(getHistoryStorageConsent()).toBeNull();
    values.delete('ausgegeben-trusted-device-owner');
    values.set('ausgegeben-history-storage-consent', 'partial');
    expect(getHistoryStorageConsent()).toBeNull();
    await setPersistentStorageEnabled(true);
    expect(JSON.parse(values.get(PERSISTENT_STORAGE_KEY)!)).toMatchObject({ owner: 'test-owner' });
    resetFirebaseAuthForTests({ currentUser: { uid: 'other-owner' } } as import('firebase/auth').Auth);
    expect(isPersistentStorageEnabled()).toBe(false);
  });

  it('does not apply pending consent to the account that replaces the initiating user', async () => {
    const enabling = setPersistentStorageEnabled(true);
    resetFirebaseAuthForTests({ currentUser: { uid: 'other-owner' } } as import('firebase/auth').Auth);
    await expect(enabling).rejects.toThrow('storage_consent_session_changed');
    expect(values.has(PERSISTENT_STORAGE_KEY)).toBe(false);
  });

  it('keeps another owner’s grant during local account cleanup', async () => {
    await setPersistentStorageEnabled(true);
    expect(resetPersistentStorageEnabled('other-owner')).toBe(true);
    expect(isPersistentStorageEnabled()).toBe(true);
    expect(resetPersistentStorageEnabled('test-owner')).toBe(true);
    expect(isPersistentStorageEnabled()).toBe(false);
  });

  it('resetPersistentStorageEnabled never throws, even if storage access fails', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('storage disabled'); },
      setItem: () => { throw new Error('storage disabled'); },
      removeItem: () => { throw new Error('storage disabled'); },
    });

    expect(() => resetPersistentStorageEnabled()).not.toThrow();
  });
});
