import { afterAll, expect, it } from 'vitest';
import { deleteApp, initializeApp, type FirebaseApp } from 'firebase/app';
import { connectFirestoreEmulator, doc, getDocFromServer, getFirestore, terminate, type Firestore } from 'firebase/firestore';
import { acquireRecoveryLease } from '@/services/restoreOperation';

// The Android emulator test launches this independent SDK using its actual Auth emulator token.
const stage = process.env.RECOVERY_CONTENTION_STAGE;
let app: FirebaseApp | undefined;
let db: Firestore | undefined;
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
  } else throw new Error('Unexpected contention stage');
});
