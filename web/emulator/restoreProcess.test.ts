import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { collection, doc, getDoc, getDocs, setDoc } from 'firebase/firestore';
import { createBackup } from '@/services/backupFormat';
import { executeReplace, getRestoreOperation, resumeReplace, rollbackReplace } from '@/services/backupReplace';
import { enforcedFirestore, resetEnforcedHarness, rulesEnv, startEnforcedHarness, stopEnforcedHarness, TEST_UID } from './enforcedHarness';
import { restoreQuotaWindow } from './restoreQuotaWindow';

vi.mock('@/services/firebase', async importOriginal => {
  const actual = await importOriginal<typeof import('@/services/firebase')>();
  const { enforcedFirestore: database } = await import('./enforcedHarness');
  return { ...actual, getFirebaseFirestore: database };
});

const phase = process.env.RESTORE_PROCESS_PHASE;
const omitted = { id: 'omitted', amount: 7.25, dateMillis: 1_700_000_000_000, categoryId: 'food',
  note: 'Synthetic historical entry', transactionType: 'expense' };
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

it.runIf(phase === 'rollback-seed')('leaves an incomplete historical snapshot on the server for another process', async () => {
  await resetEnforcedHarness();
  await setDoc(doc(enforcedFirestore(), 'users', TEST_UID, 'categories', 'food'), {
    ...backup.categories[0], updatedAt: 1000,
  });
  await expect(executeReplace(backup, TEST_UID, { failAfterSnapshot: true }))
    .rejects.toThrow('FAULT_INJECTED_AFTER_SNAPSHOT');
  await rulesEnv().withSecurityRulesDisabled(async context => {
    await context.firestore().doc(`users/${TEST_UID}/expenses/${omitted.id}`).set(omitted);
  });
});

it.runIf(phase === 'rollback-check')('refuses direct rollback in a fresh process and leaves the original intact', async () => {
  const operation = (await getRestoreOperation(TEST_UID))!;
  expect(operation.error).toBe('FAULT_INJECTED_AFTER_SNAPSHOT');
  await expect(rollbackReplace(operation, TEST_UID)).rejects.toThrow('SNAPSHOT_SOURCE_COUNT_MISMATCH');
  expect((await getDoc(doc(enforcedFirestore(), 'users', TEST_UID, 'expenses', omitted.id))).data()).toEqual(omitted);
  expect(await getRestoreOperation(TEST_UID)).toEqual(operation);
});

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

it.runIf(phase === 'capture-interrupt')('kills the process after the source page and cursor commit together', async () => {
  await resetEnforcedHarness();
  await rulesEnv().withSecurityRulesDisabled(async context => {
    const fixture = context.firestore();
    const batch = fixture.batch();
    batch.set(fixture.doc(`users/${TEST_UID}/categories/food`), { ...backup.categories[0], updatedAt: 1000 });
    for (const [index, row] of backup.expenses.slice(0, 301).entries()) {
      const id = `old-${String(index).padStart(3, '0')}`;
      batch.set(fixture.doc(`users/${TEST_UID}/expenses/${id}`), { ...row, id, updatedAt: 1000 });
    }
    await batch.commit();
  });
  await executeReplace(backup, TEST_UID, {
    afterCapturePage(checkpoint) {
      if (checkpoint.stage === 'expenses' && checkpoint.expenseRows === 300) {
        process.stdout.write('CAPTURE_CHECKPOINT_COMMITTED\n', () => process.kill(process.pid, 'SIGKILL'));
        return new Promise<void>(() => {});
      }
    },
  });
  throw new Error('Expected process termination');
});

it.runIf(phase === 'capture-resume')('seals that same capture using only one remaining source expense read', async () => {
  const before = (await getRestoreOperation(TEST_UID))!;
  expect(before).toMatchObject({
    phase: 'PREPARING', captureCheckpoint: { stage: 'expenses', afterId: 'old-299', expenseRows: 300 },
  });
  expect(before.progress!.leaseExpiresAt! - before.progress!.lastBatchCommittedAt!).toBeGreaterThan(180_000);
  await rulesEnv().withSecurityRulesDisabled(async context => {
    await context.firestore().doc(`users/${TEST_UID}/meta/restoreOperation`).update({ 'progress.leaseExpiresAt': 1 });
  });
  let delivered = 0;
  await expect(resumeReplace(before, backup, TEST_UID, {
    onExpenseRead(count) { delivered += count; },
    failAfterSnapshot: true,
  })).rejects.toThrow('FAULT_INJECTED_AFTER_SNAPSHOT');
  expect(delivered).toBe(1);
  expect(await getRestoreOperation(TEST_UID)).toMatchObject({
    phase: 'FAILED_RECOVERABLE', snapshotMeta: { totalExpenses: 301 },
  });
});
