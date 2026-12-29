import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { getIdTokenResult } = vi.hoisted(() => ({ getIdTokenResult: vi.fn() }));
vi.mock('@/services/firebase', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/firebase')>()),
  getFirebaseAuth: () => ({ currentUser: { getIdTokenResult } }),
}));
const { saveProblemKey } = await import('@/services/saveProblem');
const { EmailNotVerifiedError } = await import('@/repositories/expenseRepository');

const refused = Object.assign(new Error('Missing or insufficient permissions.'), { code: 'permission-denied' });
const serverTime = Date.parse('2026-12-28T12:00:00Z');
const deviceAheadBy = (minutes: number) => vi.setSystemTime(serverTime + minutes * 60_000);

describe('why a transaction was not saved', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    getIdTokenResult.mockReset().mockResolvedValue({ issuedAtTime: new Date(serverTime).toUTCString() });
  });
  afterEach(() => { vi.useRealTimers(); });

  it.each([[10, 'errorClockFast'], [4, 'errorSaveFailed'], [0, 'errorSaveFailed'], [-10, 'errorSaveFailed']])(
    'with a clock %i minutes ahead a refusal reads %s', async (minutes, key) => {
      deviceAheadBy(minutes);
      expect(await saveProblemKey(refused)).toBe(key);
    });

  it('blames nothing it could not check', async () => {
    deviceAheadBy(10);
    getIdTokenResult.mockRejectedValueOnce(new Error('auth/network-request-failed'));
    expect(await saveProblemKey(refused)).toBe('errorSaveFailed');
    getIdTokenResult.mockReturnValueOnce(new Promise(() => {}));
    const slow = saveProblemKey(refused);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await slow).toBe('errorSaveFailed');
  });

  it('names known causes without asking the server', async () => {
    deviceAheadBy(10);
    expect(await saveProblemKey(new EmailNotVerifiedError())).toBe('authVerifyRequired');
    expect(await saveProblemKey(new Error('ACCOUNT_RESTORE_IN_PROGRESS'))).toBe('errorRestoreRunning');
    expect(await saveProblemKey(new Error('offline'))).toBe('errorSaveFailed');
    expect(getIdTokenResult).not.toHaveBeenCalled();
  });
});
