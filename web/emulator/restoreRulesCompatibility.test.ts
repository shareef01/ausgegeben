import { doc, getDocFromServer, setDoc, writeBatch } from 'firebase/firestore';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { expenseRepository } from '@/repositories/expenseRepository';
import { createBackup } from '@/services/backupFormat';
import { executeReplace, getRestoreOperation, readSafetySnapshot, rollbackReplace } from '@/services/backupReplace';
import { acquireRecoveryLease } from '@/services/restoreOperation';
import { enforcedFirestore, resetEnforcedHarness, rulesEnv, startEnforcedHarness, stopEnforcedHarness, TEST_UID } from './enforcedHarness';

vi.mock('@/services/firebase', async importOriginal => {
  const actual = await importOriginal<typeof import('@/services/firebase')>();
  const { enforcedFirestore } = await import('./enforcedHarness');
  return { ...actual, getFirebaseFirestore: enforcedFirestore };
});

const userPath = `users/${TEST_UID}`;
const category = { id: 'matrix', name: 'Synthetic category', iconName: 'home', colorInt: -1,
  transactionType: 'expense' as const, sortOrder: 0 };
const original = { amount: 12.34, dateMillis: 1700000000000, categoryId: category.id,
  note: 'Original keyed expense', transactionType: 'expense' as const };
const key = 'synthetic-matrix-idempotency-key';
const oldClient = process.env.RESTORE_MATRIX_CLIENT === 'pre-key';
const oldRules = process.env.RESTORE_MATRIX_RULES === 'pre-key';

beforeAll(startEnforcedHarness);
beforeEach(async () => {
  await resetEnforcedHarness();
  await setDoc(doc(enforcedFirestore(), userPath, 'categories', category.id), { ...category, updatedAt: 1000 });
});
afterAll(stopEnforcedHarness);

function replacement(id: string) {
  return createBackup({
    appVersion: 'matrix', preferences: { currency: 'EUR', monthlyBudget: null }, categories: [category],
    expenses: [{ ...original, id, note: 'Changed by Replace', amount: 99.01 }],
  });
}

it('keeps ordinary writes and tests same-ID keyed rollback after partial Replace', async () => {
  const db = enforcedFirestore();
  const id = await expenseRepository.insertExpense(original, key);
  expect(await expenseRepository.insertExpense(original, key)).toBe(id);
  const ordinaryId = await expenseRepository.insertExpense({ ...original, note: 'Ordinary write' });
  const ordinary = { ...original, id: ordinaryId, note: 'Ordinary write' };
  await expenseRepository.updateExpense({ ...ordinary, note: 'Ordinary edit' }, ordinary);
  const ordinaryRef = doc(db, userPath, 'expenses', ordinaryId);
  expect((await getDocFromServer(ordinaryRef)).data()?.note).toBe('Ordinary edit');

  await expect(executeReplace(replacement(id), TEST_UID, { failAfterExpenseUpsertBatch: 1 }))
    .rejects.toThrow('FAULT_INJECTED_AFTER_EXPENSE_UPSERT_BATCH');
  const keyed = doc(db, userPath, 'expenses', id);
  expect((await getDocFromServer(keyed)).data()?.amount).toBe(99.01);
  expect((await getDocFromServer(ordinaryRef)).exists()).toBe(false);
  const failure = (await getRestoreOperation(TEST_UID))!;
  expect(failure.phase).toBe('FAILED_RECOVERABLE');
  const attempt = rollbackReplace(failure, TEST_UID);
  if (!oldClient && oldRules) {
    await expect(attempt).rejects.toMatchObject({ code: 'permission-denied' });
    expect(await getRestoreOperation(TEST_UID)).toMatchObject({
      phase: 'FAILED_RECOVERABLE', snapshotMeta: { totalExpenses: 2 },
    });
    expect((await readSafetySnapshot(TEST_UID)).expenses.map(row => row.id).sort()).toEqual([id, ordinaryId].sort());
    expect((await getDocFromServer(keyed)).data()?.amount).toBe(99.01);
  } else {
    await attempt;
    expect((await getDocFromServer(keyed)).data()).toMatchObject(original);
    expect((await getDocFromServer(keyed)).data()?.idempotencyKey).toBe(oldClient ? undefined : key);
    expect((await getDocFromServer(ordinaryRef)).data()?.note).toBe('Ordinary edit');
    expect((await getRestoreOperation(TEST_UID))?.phase).toBe('ROLLED_BACK');
  }
});

it('refuses keyed writes outside the live journaled rollback batch', async () => {
  const db = enforcedFirestore();
  const id = await expenseRepository.insertExpense(original, key);
  await expect(executeReplace(replacement(id), TEST_UID, { failAfterExpenseUpsertBatch: 1 }))
    .rejects.toThrow('FAULT_INJECTED_AFTER_EXPENSE_UPSERT_BATCH');
  const operation = (await getRestoreOperation(TEST_UID))!;
  const active = await acquireRecoveryLease(db, TEST_UID, 'matrix-rollback-holder', true, {
    phase: 'ROLLING_BACK', platform: 'web', fingerprint: operation.backupFingerprint,
    operationId: operation.operationId,
  });
  const expense = doc(db, userPath, 'expenses', id);
  const journal = doc(db, userPath, 'meta', 'restoreOperation');
  const patched = { ...original, idempotencyKey: key, updatedAt: Date.now() + 1000 };
  const progress = { ...active.progress, step: 'rollback_expenses' };
  const checkpoint = { direction: 'rollback', stage: 'done' };
  const mutation = (phase: string, step = 'rollback_expenses') => {
    const batch = writeBatch(db);
    batch.update(expense, patched);
    batch.update(journal, { updatedAt: active.updatedAt + 1, phase, progress: { ...progress, step }, expenseCheckpoint: checkpoint });
    return batch.commit();
  };
  await expect(setDoc(expense, patched, { merge: true })).rejects.toMatchObject({ code: 'permission-denied' });
  await expect(mutation('APPLYING')).rejects.toMatchObject({ code: 'permission-denied' });
  await expect(mutation('ROLLING_BACK', 'rollback_categories')).rejects.toMatchObject({ code: 'permission-denied' });
  await rulesEnv().withSecurityRulesDisabled(async context => {
    await context.firestore().doc(`${userPath}/meta/restoreOperation`).update({ 'progress.leaseExpiresAt': 1 });
  });
  await expect(mutation('ROLLING_BACK')).rejects.toMatchObject({ code: 'permission-denied' });
  expect((await getDocFromServer(expense)).data()?.amount).toBe(99.01);
});
