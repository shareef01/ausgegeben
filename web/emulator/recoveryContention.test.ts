import { afterAll, expect, it, vi } from 'vitest';
import { deleteApp, initializeApp, type FirebaseApp } from 'firebase/app';
import { connectFirestoreEmulator, doc, getDocFromServer, getFirestore, terminate, type Firestore } from 'firebase/firestore';
import { acquireRecoveryLease } from '@/services/restoreOperation';
import { executeReplace, getRestoreOperation, resumeReplace } from '@/services/backupReplace';
import { BACKUP_FORMAT_IDENTIFIER } from '@/services/backupFormat';
import { useAuthStore } from '@/services/authStore';

// The Android emulator test launches this independent SDK using its actual Auth emulator token.
const stage = process.env.RECOVERY_CONTENTION_STAGE;
let app: FirebaseApp | undefined;
let db: Firestore | undefined;
vi.mock('@/services/firebase', async importOriginal => ({
  ...await importOriginal<typeof import('@/services/firebase')>(), getFirebaseFirestore: () => db,
}));
afterAll(async () => {
  if (db) await terminate(db);
  if (app) await deleteApp(app);
});

it.runIf(!!stage)('uses the Web recovery transaction against the Android account and Rules', async () => {
  const host = /^127\.0\.0\.1:(\d+)$/.exec(process.env.FIRESTORE_EMULATOR_HOST ?? '');
  const uid = process.env.RECOVERY_CONTENTION_UID;
  const token = process.env.RECOVERY_CONTENTION_TOKEN;
  if (!host || !uid || !token) throw new Error('Expected loopback Firestore and synthetic Auth credentials');
  app = initializeApp({ projectId: 'demo-ausgegeben', apiKey: 'synthetic-recovery-contention' });
  db = getFirestore(app);
  connectFirestoreEmulator(db, '127.0.0.1', Number(host[1]), { mockUserToken: token });
  const journal = doc(db, 'users', uid, 'meta', 'restoreOperation');
  const before = (await getDocFromServer(journal)).data()!;
  const claim = { phase: 'PREPARING', platform: 'web', fingerprint: 'web-contention-fixture' } as const;
  if (stage === 'android-holds') {
    expect(before).toMatchObject({ phase: 'PREPARING', initiatorPlatform: 'android' });
    await expect(acquireRecoveryLease(db, uid, 'web-contender', false, claim))
      .rejects.toThrow('CONCURRENT_OPERATION_LEASE_ACTIVE');
    await expect(acquireRecoveryLease(db, uid, 'web-contender', true, {
      ...claim, fingerprint: before.backupFingerprint, operationId: before.operationId,
    })).rejects.toThrow('CONCURRENT_OPERATION_LEASE_ACTIVE');
    expect((await getDocFromServer(journal)).data()).toEqual(before);
  } else if (stage === 'web-holds') {
    expect(before).toMatchObject({ phase: 'COMPLETED', initiatorPlatform: 'android' });
    await expect(acquireRecoveryLease(db, uid, 'web-owner', false, claim)).resolves.toMatchObject({
      phase: 'PREPARING', initiatorPlatform: 'web', progress: { leaseHolder: 'web-owner' },
    });
  } else if (stage === 'web-replaces') {
    const id = process.env.RECOVERY_CONTENTION_EXPENSE_ID;
    if (!id) throw new Error('Expected the expense observed by the Android client');
    const expense = (await getDocFromServer(doc(db, 'users', uid, 'expenses', id))).data();
    if (!expense) throw new Error('Expected a seeded expense');
    const category = (await getDocFromServer(doc(db, 'users', uid, 'categories', expense.categoryId))).data();
    if (!category) throw new Error('Expected a seeded expense category');
    useAuthStore.setState({ user: { uid, email: null, displayName: null, emailVerified: true } });
    const { amount, dateMillis, categoryId, note, transactionType, updatedAt } = expense;
    const backup = {
      format: BACKUP_FORMAT_IDENTIFIER, schemaVersion: 1, appVersion: 'test', exportedAt: new Date().toISOString(),
      expenses: [{ id, amount, dateMillis, categoryId, note, transactionType, updatedAt }],
      categories: [{ id: categoryId, name: category.name, iconName: category.iconName, colorInt: category.colorInt,
        sortOrder: category.sortOrder, transactionType: category.transactionType }],
      preferences: { currency: 'EUR', monthlyBudget: null },
    };
    await expect(executeReplace(backup, uid, { failAfterSnapshot: true })).rejects.toThrow('FAULT_INJECTED_AFTER_SNAPSHOT');
    const operation = await getRestoreOperation(uid);
    if (!operation) throw new Error('Expected restoreOperation after snapshot capture');
    await expect(resumeReplace(operation, backup, uid)).resolves.toMatchObject({ phase: 'COMPLETED' });
    expect((await getDocFromServer(doc(db, 'users', uid, 'expenses', id))).data()?.updatedAt).toBe(updatedAt);
  } else throw new Error('Unexpected contention stage');
});
