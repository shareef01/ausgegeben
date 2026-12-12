import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { collection, getDocs } from 'firebase/firestore';
import { createBackup } from '@/services/backupFormat';
import { executeReplace, getRestoreOperation, resumeReplace } from '@/services/backupReplace';
import { enforcedFirestore, resetEnforcedHarness, rulesEnv, startEnforcedHarness, stopEnforcedHarness, TEST_UID } from './enforcedHarness';
import { restoreQuotaWindow } from './restoreQuotaWindow';

vi.mock('@/services/firebase', async importOriginal => {
  const actual = await importOriginal<typeof import('@/services/firebase')>();
  const { enforcedFirestore: database } = await import('./enforcedHarness');
  return { ...actual, getFirebaseFirestore: database };
});

const phase = process.env.RESTORE_PROCESS_PHASE;
const backup = createBackup({
  appVersion: 'fixture',
  preferences: { currency: 'EUR', monthlyBudget: null },
  categories: [{ id: 'food', name: 'Food', iconName: 'food', colorInt: -1, sortOrder: 0, transactionType: 'expense' }],
  expenses: Array.from({ length: 401 }, (_, index) => ({
    id: `row-${String(index).padStart(3, '0')}`, amount: 1.25, dateMillis: 1_700_000_000_000,
    categoryId: 'food', note: 'Synthetic process test', transactionType: 'expense',
  })),
});
backup.exportedAt = '2026-12-12T10:00:00.000Z';

beforeAll(async () => { if (phase) await startEnforcedHarness(); });
afterAll(async () => { if (phase) await stopEnforcedHarness(); });

it.runIf(phase === 'interrupt')('exits the process immediately after a real fenced expense commit', async () => {
  await resetEnforcedHarness();
  await executeReplace(backup, TEST_UID, {
    afterExpenseCommit(checkpoint) {
      if (checkpoint.stage === 'upsert' && checkpoint.nextBatch === 1) {
        process.stdout.write('RESTORE_CHECKPOINT_COMMITTED\n', () => process.kill(process.pid, 'SIGKILL'));
        return new Promise<void>(() => {});
      }
    },
  });
  throw new Error('Expected process termination');
});

it.runIf(phase === 'resume')('resumes that same checkpoint in a fresh process and SDK instance', async () => {
  const before = (await getRestoreOperation(TEST_UID))!;
  expect(before).toMatchObject({
    phase: 'APPLYING', expenseCheckpoint: { stage: 'upsert', nextBatch: 1 },
  });
  await rulesEnv().withSecurityRulesDisabled(async context => {
    await context.firestore().doc(`users/${TEST_UID}/meta/restoreOperation`)
      .update({ 'progress.leaseExpiresAt': 1 });
  });
  const window = restoreQuotaWindow({ read: 1, write: 2, delete: 0 });
  const reordered = { ...backup, expenses: [...backup.expenses].reverse() };
  await expect(resumeReplace(before, reordered, TEST_UID, window.faults)).resolves.toMatchObject({ phase: 'COMPLETED' });
  expect(window.charged).toEqual({ read: 1, write: 2, delete: 0 });
  const ledger = await getDocs(collection(enforcedFirestore(), 'users', TEST_UID, 'expenses'));
  expect(ledger.size).toBe(401);
});
