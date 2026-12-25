/**
 * The Replace operation document (meta/restoreOperation) and the recovery lease that
 * stops two tabs or devices from running the same Replace at once.
 */
import {
  doc,
  deleteField,
  getDoc,
  getDocFromServer,
  runTransaction,
  setDoc,
  updateDoc,
  type Firestore,
} from 'firebase/firestore';
import { getFirebaseFirestore } from '@/services/firebase';
import { META_COLLECTION, RESTORE_OPERATION_DOC } from '@/repositories/firestorePaths';
import type { RestoreOperationDoc } from '@/services/backupReplace';

/**
 * Reads the current durable restore operation document, if any.
 */
export async function getRestoreOperation(userId: string): Promise<RestoreOperationDoc | null> {
  const db = getFirebaseFirestore();
  if (!db) return null;

  const ref = doc(db, 'users', userId, META_COLLECTION, RESTORE_OPERATION_DOC);
  const snap = await getDoc(ref);
  if (!snap.exists()) return null;

  return snap.data() as RestoreOperationDoc;
}

/**
 * Writes or updates the durable restore operation document.
 */
export async function setRestoreOperation(userId: string, op: RestoreOperationDoc): Promise<void> {
  const db = getFirebaseFirestore();
  if (!db) throw new Error('FIRESTORE_UNAVAILABLE');

  const ref = doc(db, 'users', userId, META_COLLECTION, RESTORE_OPERATION_DOC);
  await setDoc(ref, op);
}

/** Keeps the terminal generation in Firestore after the UI is dismissed. */
export async function dismissRestoreJournal(userId: string): Promise<void> {
  const db = getFirebaseFirestore();
  if (!db) return;
  await updateDoc(doc(db, 'users', userId, META_COLLECTION, RESTORE_OPERATION_DOC), { dismissed: true });
}

export const RECOVERY_LEASE_DURATION_MS = 60_000;
// Capture pages can take longer to materialize on large ledgers.
const CAPTURE_LEASE_DURATION_MS = 240_000;
export const CAPTURING_SNAPSHOT = 'capturing_snapshot';
export const RECOVERY_QUOTA_ERROR = 'RESOURCE_EXHAUSTED';

export function expenseRecoveryGeneration(operation?: { operationId?: unknown; phase?: unknown }): string {
  return operation ? `${operation.operationId}:${operation.phase}` : '';
}

export function expenseWriteFence(generation: string) {
  return { generation, nonce: crypto.randomUUID() };
}

export type ExpenseRecoveryDirection = 'replace' | 'rollback';
export interface CaptureCheckpoint {
  stage: 'expenses' | 'receipts' | 'finalize';
  afterId?: string;
  expenseChunks: number;
  expenseRows: number;
  receiptChunks: number;
  receiptRows: number;
  tail: number;
  nextHeader: number;
}
export type ExpenseCheckpoint = { direction: ExpenseRecoveryDirection } & (
  | { stage: 'scan'; afterId: string }
  | { stage: 'upsert'; nextBatch: number }
  | { stage: 'done' }
);

export function isRestoreQuotaError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error &&
    error.code === 'resource-exhausted';
}

export function canCancelSnapshotCapture(op: RestoreOperationDoc): boolean {
  return !op.snapshotMeta && op.progress?.step === CAPTURING_SNAPSHOT &&
    (op.phase === 'PREPARING' || (op.phase === 'FAILED_RECOVERABLE' && op.failedFromPhase === 'PREPARING'));
}

export interface RestoreFence {
  holderId: string;
  fencingToken: number;
  nextUpdatedAt: () => number;
  step: string;
  batchIndex?: number;
}

export function restoreFenceUpdatePayload(fence: RestoreFence): Record<string, unknown> {
  const ts = fence.nextUpdatedAt();
  return {
    updatedAt: ts,
    'progress.fencingToken': fence.fencingToken,
    'progress.leaseHolder': fence.holderId,
    'progress.leaseExpiresAt': Date.now() + (fence.step === CAPTURING_SNAPSHOT
      ? CAPTURE_LEASE_DURATION_MS : RECOVERY_LEASE_DURATION_MS),
    'progress.lastBatchCommittedAt': ts,
    'progress.step': fence.step,
    ...(fence.batchIndex !== undefined ? { 'progress.batchIndex': fence.batchIndex } : {}),
  };
}

export async function acquireRecoveryLease(
  db: Firestore,
  userId: string,
  holderId: string,
  isResume: boolean,
  claim: {
    phase: 'PREPARING' | 'ROLLING_BACK';
    platform: 'web';
    fingerprint: string;
    legacyFingerprint?: string;
    operationId?: string;
    beforeRollbackClaim?: (previous: RestoreOperationDoc) => Promise<void>;
  },
): Promise<RestoreOperationDoc> {
  const ref = doc(db, 'users', userId, META_COLLECTION, RESTORE_OPERATION_DOC);
  // Honor SDK offline mode before starting a transaction.
  const observed = (await getDocFromServer(ref)).data() as RestoreOperationDoc | undefined;
  if (claim.beforeRollbackClaim && observed) {
    if (observed.operationId !== claim.operationId) throw new Error('SNAPSHOT_OPERATION_MISMATCH');
    await claim.beforeRollbackClaim(observed);
  }
  return await runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    const now = Date.now();
    let fencingToken = 1;
    let existingOp: RestoreOperationDoc | null = null;
    let operationId = `replace_${now}_${Math.random().toString(36).slice(2, 8)}`;

    if (snap.exists()) {
      existingOp = snap.data() as RestoreOperationDoc;
      const isInFlight = existingOp.phase !== 'COMPLETED' && existingOp.phase !== 'ROLLED_BACK';
      const currentHolder = existingOp.progress?.leaseHolder;
      const expiresAt = existingOp.progress?.leaseExpiresAt ?? 0;
      fencingToken = (existingOp.progress?.fencingToken ?? 0) + 1;

      if (!isResume && isInFlight) {
        if (currentHolder && currentHolder !== holderId && expiresAt > now) {
          throw new Error('CONCURRENT_OPERATION_LEASE_ACTIVE: Another browser tab or device is actively processing this restore operation');
        }
        throw new Error(`UNRESOLVED_RESTORE_OPERATION: ${existingOp.phase}`);
      }

      if (isInFlight) {
        if (currentHolder && currentHolder !== holderId && expiresAt > now) {
          throw new Error('CONCURRENT_OPERATION_LEASE_ACTIVE: Another browser tab or device is actively processing this restore operation');
        }
        operationId = existingOp.operationId;
      }
    }
    if (isResume && (!existingOp || ['COMPLETED', 'ROLLED_BACK'].includes(existingOp.phase) ||
      (claim.operationId !== undefined && claim.operationId !== existingOp.operationId) ||
      (existingOp.backupFingerprint !== claim.fingerprint &&
        existingOp.backupFingerprint !== claim.legacyFingerprint))) {
      throw new Error('RESTORE_OPERATION_CHANGED');
    }
    if (isResume && claim.phase === 'ROLLING_BACK' && !existingOp?.snapshotMeta) {
      throw new Error('SNAPSHOT_NOT_FOUND');
    }
    if (isResume && existingOp?.error?.startsWith('SNAPSHOT_SOURCE_COUNT_MISMATCH:')) {
      throw new Error(existingOp.error);
    }
    if (isResume && existingOp?.initiatorPlatform && existingOp.initiatorPlatform !== claim.platform) {
      throw new Error('RESTORE_ORIGIN_PLATFORM_REQUIRED');
    }
    // The source is frozen while sealed. A recovery commit after validation
    // also advances the journal, so the proof must belong to this version.
    if (claim.beforeRollbackClaim && (!observed || !existingOp ||
      observed.operationId !== existingOp.operationId || observed.updatedAt !== existingOp.updatedAt ||
      observed.phase !== existingOp.phase || observed.progress?.fencingToken !== existingOp.progress?.fencingToken)) {
      throw new Error('RESTORE_OPERATION_CHANGED');
    }
    const operation: RestoreOperationDoc = {
      operationId,
      ownerUid: userId,
      mode: 'replace',
      backupFingerprint: claim.fingerprint,
      phase: claim.phase,
      initiatorPlatform: claim.platform,
      createdAt: isResume && existingOp ? existingOp.createdAt : now,
      updatedAt: Math.max(now, (existingOp?.updatedAt ?? 0) + 1),
      ...(isResume && existingOp?.snapshotMeta ? { snapshotMeta: existingOp.snapshotMeta } : {}),
      ...(isResume && existingOp?.captureCheckpoint ? { captureCheckpoint: existingOp.captureCheckpoint } : {}),
      ...(isResume && existingOp?.snapshotMeta && existingOp.backupFingerprint === claim.fingerprint &&
        (claim.phase === 'ROLLING_BACK' || existingOp.expenseCheckpoint?.direction === 'replace') &&
        existingOp.expenseCheckpoint
        ? { expenseCheckpoint: existingOp.expenseCheckpoint } : {}),
      progress: {
        leaseHolder: holderId,
        leaseExpiresAt: now + (claim.phase === 'PREPARING' && (!isResume || !existingOp?.snapshotMeta)
          ? CAPTURE_LEASE_DURATION_MS : RECOVERY_LEASE_DURATION_MS),
        fencingToken,
        ...(claim.phase === 'PREPARING' ? { step: CAPTURING_SNAPSHOT } : {}),
      },
    };
    tx.set(ref, operation);
    return operation;
  });
}

/** Re-read the journal before publishing a failure in case a batch committed without an acknowledgement. */
export async function recordRestoreFailure(db: Firestore, failure: RestoreOperationDoc): Promise<void> {
  const ref = doc(db, 'users', failure.ownerUid, META_COLLECTION, RESTORE_OPERATION_DOC);
  await runTransaction(db, async tx => {
    const current = (await tx.get(ref)).data() as RestoreOperationDoc | undefined;
    if (!current || current.operationId !== failure.operationId ||
        current.phase === 'COMPLETED' || current.phase === 'ROLLED_BACK' ||
        current.progress?.leaseHolder !== failure.progress?.leaseHolder ||
        current.progress?.fencingToken !== failure.progress?.fencingToken) return;
    tx.set(ref, {
      ...failure,
      updatedAt: Math.max(failure.updatedAt, current.updatedAt + 1),
      ...(current.snapshotMeta ? { snapshotMeta: current.snapshotMeta } : {}),
      ...(current.captureCheckpoint && failure.phase !== 'ROLLED_BACK' ? { captureCheckpoint: current.captureCheckpoint } : {}),
      ...(current.expenseCheckpoint ? { expenseCheckpoint: current.expenseCheckpoint } : {}),
    });
  });
}

export async function cancelSnapshotCapture(db: Firestore, operation: RestoreOperationDoc): Promise<void> {
  const ref = doc(db, 'users', operation.ownerUid, META_COLLECTION, RESTORE_OPERATION_DOC);
  await runTransaction(db, async tx => {
    const current = (await tx.get(ref)).data() as RestoreOperationDoc | undefined;
    if (current?.operationId !== operation.operationId || !canCancelSnapshotCapture(current)) {
      throw new Error('RESTORE_OPERATION_CHANGED');
    }
    if ((current.progress?.leaseExpiresAt ?? 0) >= Date.now()) {
      throw new Error('CONCURRENT_OPERATION_LEASE_ACTIVE');
    }
    tx.update(ref, {
      phase: 'ROLLED_BACK', updatedAt: Math.max(Date.now(), current.updatedAt + 1), captureCheckpoint: deleteField(),
    });
  });
}

export async function verifyAndRenewRecoveryLease(
  db: Firestore,
  userId: string,
  holderId: string,
  fencingToken: number,
): Promise<void> {
  const ref = doc(db, 'users', userId, META_COLLECTION, RESTORE_OPERATION_DOC);
  await runTransaction(db, async tx => {
    const data = (await tx.get(ref)).data() as RestoreOperationDoc | undefined;
    if (data?.progress?.leaseHolder !== holderId) {
      throw new Error('LEASE_LOST');
    }
    if (data.progress.fencingToken !== fencingToken) {
      throw new Error('FENCING_TOKEN_MISMATCH');
    }
    // Lease heartbeats must not advance the revision used to fence financial batches.
    tx.update(ref, { 'progress.leaseExpiresAt': Date.now() + RECOVERY_LEASE_DURATION_MS });
  });
}
