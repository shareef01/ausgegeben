import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { collection, deleteDoc, disableNetwork, doc, enableNetwork, getDoc, getDocFromCache, getDocs, setDoc, updateDoc, waitForPendingWrites, writeBatch, type Firestore } from 'firebase/firestore';
import {
  enforcedFirestore,
  resetEnforcedHarness,
  recreateEnforcedFirestore,
  rulesEnv,
  startEnforcedHarness,
  stopEnforcedHarness,
  TEST_UID,
} from './enforcedHarness';
import { useAuthStore } from '@/services/authStore';
import {
  BACKUP_FORMAT_IDENTIFIER,
  CURRENT_BACKUP_SCHEMA_VERSION,
  type AusgegebenBackup,
} from '@/services/backupFormat';
import { restoreBackup } from '@/services/backupRestore';
import { MAX_SNAPSHOT_CHUNKS } from '@/services/restoreLimits';
import { expenseRepository } from '@/repositories/expenseRepository';
import { restoreQuotaWindow, quotaExhausted } from './restoreQuotaWindow';
import { acquireRecoveryLease, expenseWriteFence } from '@/services/restoreOperation';
import {
  createSafetySnapshot,
  dismissCompletedOperation,
  executeReplace,
  getRestoreOperation,
  SNAPSHOT_CHUNK_SIZE,
  resumeReplace,
  rollbackReplace,
  readSafetySnapshot,
} from '@/services/backupReplace';

let expenseClient: Firestore | undefined;
vi.mock('@/services/firebase', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/firebase')>();
  const { enforcedFirestore: db } = await import('./enforcedHarness');
  return { ...actual, getFirebaseFirestore: () => expenseClient ?? db() };
});

describe('backupReplace on real Firestore emulator with rules enforced', () => {
  beforeAll(async () => {
    await startEnforcedHarness();
  });

  afterAll(async () => {
    await stopEnforcedHarness();
  });

  beforeEach(async () => {
    await resetEnforcedHarness();
    useAuthStore.setState({
      user: {
        uid: TEST_UID,
        email: 'enforced-test@example.com',
        displayName: null,
        emailVerified: true,
      },
    });
  });

  it('refuses a snapshot past the rules chunk cap before writing anything', async () => {
    const row = {
      id: 'x', amount: 1, dateMillis: 1700000000000, categoryId: 'c', note: '', transactionType: 'expense' as const,
    };
    const expenses = Array.from({ length: SNAPSHOT_CHUNK_SIZE * MAX_SNAPSHOT_CHUNKS + 1 }, (_, i) => ({ ...row, id: `e${i}` }));
    await expect(createSafetySnapshot(TEST_UID, 'op-too-large', expenses, [], null)).rejects.toThrow('SNAPSHOT_TOO_LARGE');
    const written = await getDocs(collection(enforcedFirestore(), 'users', TEST_UID, 'restoreSnapshot'));
    expect(written.empty).toBe(true);
  });

  it('round-trips 500 categories and templates and refuses oversized UTF-8 metadata before writing', async () => {
    const db = enforcedFirestore();
    const uid = TEST_UID;
    const timestamp = Date.now();
    const operationId = 'replace-large-metadata';
    const journal = doc(db, 'users', uid, 'meta', 'restoreOperation');
    await setDoc(journal, {
      operationId, ownerUid: uid, mode: 'replace', backupFingerprint: 'synthetic',
      phase: 'PREPARING', createdAt: timestamp, updatedAt: timestamp,
    });
    const categories = Array.from({ length: 500 }, (_, index) => ({
      ...createTestBackup({ numExpenses: 0 }).categories[0], id: `meta-category-${index}`, name: `Category ${index}`,
    }));
    const templates = categories.map((category, index) => ({
      id: `550e8400-e29b-41d4-a716-${String(index).padStart(12, '0')}`, amount: 12.5,
      categoryId: category.id, note: 'Synthetic recurring expense', transactionType: 'expense' as const,
      frequency: 'monthly' as const, interval: 1, startDate: '2026-01-01', endDate: null,
      timeZone: 'Europe/Berlin', enabled: true, nextIndex: 0, nextDate: '2026-01-01',
      createdAt: timestamp, updatedAt: timestamp,
    }));
    const oversized = templates.map(template => ({ ...template, note: '界'.repeat(1_500) }));
    await expect(createSafetySnapshot(uid, operationId, [], categories, null, [], oversized))
      .rejects.toThrow('SNAPSHOT_TOO_LARGE');
    expect((await getDocs(collection(db, 'users', uid, 'restoreSnapshot'))).empty).toBe(true);

    await createSafetySnapshot(uid, operationId, [], categories, null, [], templates);
    expect(await readSafetySnapshot(uid)).toMatchObject({
      operationId, categories: expect.arrayContaining([expect.objectContaining({ id: categories[499].id })]),
      recurringTemplates: templates,
    });
    const chunk = doc(db, 'users', uid, 'restoreSnapshot', 'chunk_0');
    await setDoc(chunk, { ...(await getDoc(chunk)).data(), chunkIndex: 1 });
    await expect(readSafetySnapshot(uid)).rejects.toThrow(/SNAPSHOT_INVALID: chunk_0\.chunkIndex/);
  });

  it('round-trips an account with multibyte notes through a replace safety snapshot', async () => {
    const db = enforcedFirestore();
    const backup = createTestBackup({ numExpenses: 1 });
    const category = backup.categories[0];
    await setDoc(doc(db, 'users', TEST_UID, 'categories', category.id), {
      ...category, updatedAt: 1000,
    });
    const note = '界'.repeat(1_500);
    const expense = { ...backup.expenses[0], note, updatedAt: 1000 };
    const ids = Array.from({ length: 300 }, (_, i) => `original-${i}`);
    for (let i = 0; i < ids.length; i += 25) {
      await Promise.all(ids.slice(i, i + 25).map((id) => (
        setDoc(doc(db, 'users', TEST_UID, 'expenses', id), { ...expense, id })
      )));
    }

    await expect(executeReplace(backup, TEST_UID, { failAfterSnapshot: true }))
      .rejects.toThrow('FAULT_INJECTED_AFTER_SNAPSHOT');
    const snapshot = await readSafetySnapshot(TEST_UID);
    expect(snapshot.expenses.map(({ id }) => id).sort()).toEqual(ids.sort());
    expect(snapshot.expenses.every((row) => row.note === note)).toBe(true);
  });

  it('ends a replace rejected by metadata preflight without changing ledger rows', async () => {
    const db = enforcedFirestore();
    const backup = createTestBackup({ numExpenses: 1 });
    const category = backup.categories[0];
    await setDoc(doc(db, 'users', TEST_UID, 'categories', category.id), { ...category, updatedAt: 1000 });
    const original = doc(db, 'users', TEST_UID, 'expenses', 'untouched');
    await setDoc(original, { ...backup.expenses[0], note: 'Keep this row', updatedAt: 1000 });
    // Fixture provisioning only. Replace itself runs as the verified owner
    // through the enforced harness.
    await rulesEnv().withSecurityRulesDisabled(async (ctx) => {
      const fixtureDb = ctx.firestore();
      const batch = fixtureDb.batch();
      const now = Date.now();
      const note = '界'.repeat(1_500);
      for (let i = 0; i < 220; i++) {
        const id = `11111111-2222-4333-8444-${String(i).padStart(12, '0')}`;
        batch.set(fixtureDb.doc(`users/${TEST_UID}/recurringTransactions/${id}`), {
          amount: 1, categoryId: category.id, note, transactionType: 'expense',
          frequency: 'monthly', interval: 1, startDate: '2026-01-01', endDate: null,
          timeZone: 'UTC', enabled: false, nextIndex: 0, nextDate: '2026-01-01',
          createdAt: now, updatedAt: now,
        });
      }
      await batch.commit();
    });

    await expect(executeReplace(backup, TEST_UID)).rejects.toThrow('SNAPSHOT_TOO_LARGE');
    expect((await getRestoreOperation(TEST_UID))?.phase).toBe('ROLLED_BACK');
    expect((await getDoc(original)).data()?.note).toBe('Keep this row');
    expect((await getDocs(collection(db, 'users', TEST_UID, 'restoreSnapshot'))).empty).toBe(true);
  });

  function createTestBackup(params?: {
    numExpenses?: number;
    prefix?: string;
    catId?: string;
    catName?: string;
    currency?: string;
  }): AusgegebenBackup {
    const num = params?.numExpenses ?? 2;
    const prefix = params?.prefix ?? 'exp';
    const catId = params?.catId ?? 'cat-food';
    const catName = params?.catName ?? 'Food & Dining';
    const currency = params?.currency ?? 'EUR';

    const expenses = [];
    for (let i = 0; i < num; i++) {
      expenses.push({
        id: `${prefix}-${i}`,
        amount: 10.5 + i,
        dateMillis: 1700000000000 + i * 1000,
        categoryId: catId,
        note: `Expense ${prefix} ${i}`,
        transactionType: 'expense' as const,
      });
    }

    return {
      format: BACKUP_FORMAT_IDENTIFIER,
      schemaVersion: CURRENT_BACKUP_SCHEMA_VERSION,
      categoryBudgets: [],
      exportedAt: '2026-10-01T00:00:00.000Z',
      appVersion: '2.0.8',
      preferences: {
        currency,
        monthlyBudget: 750,
        locale: 'en',
        themeMode: 'system',
      },
      categories: [
        {
          id: catId,
          name: catName,
          iconName: 'restaurant',
          colorInt: -16711936,
          transactionType: 'expense',
          sortOrder: 0,
        },
      ],
      expenses,
    };
  }

  it.each([
    ['zero amount', { amount: 0 }],
    ['numeric category zero', { categoryId: 0 }],
    ['missing category', { categoryId: 'absent-category' }],
    ['unexpected note type', { note: 12 }],
    ['missing transaction type', {}],
  ] as const)('rejects replace before overwriting an unsupported expense with %s', async (issue, overrides) => {
    const backup = createTestBackup({ numExpenses: 1 });
    const replacement = backup.expenses[0];
    const category = backup.categories[0];
    await setDoc(doc(enforcedFirestore(), 'users', TEST_UID, 'categories', category.id), { ...category, updatedAt: 1000 });
    const { transactionType, ...fields } = replacement;
    const original = {
      ...fields, note: 'Synthetic historical entry', updatedAt: 1000,
      ...(issue === 'missing transaction type' ? {} : { transactionType }), ...overrides,
    };
    const path = `users/${TEST_UID}/expenses/${replacement.id}`;
    await rulesEnv().withSecurityRulesDisabled(async ctx => {
      await ctx.firestore().doc(path).set(original);
    });

    await expect(executeReplace(backup, TEST_UID)).rejects.toThrow('SNAPSHOT_UNSUPPORTED_EXPENSE');
    expect((await getDoc(doc(enforcedFirestore(), path))).data()).toEqual(original);
    expect((await getRestoreOperation(TEST_UID))?.phase).toBe('ROLLED_BACK');
  });

  it('refuses to mutate or roll back against a sealed snapshot with a missing source row', async () => {
    const backup = createTestBackup({ numExpenses: 1 });
    await expect(executeReplace(backup, TEST_UID, { failAfterSnapshot: true }))
      .rejects.toThrow('FAULT_INJECTED_AFTER_SNAPSHOT');
    const original = { ...backup.expenses[0], note: 'Source row omitted from legacy capture' };
    const path = `users/${TEST_UID}/expenses/${original.id}`;
    await rulesEnv().withSecurityRulesDisabled(async ctx => { await ctx.firestore().doc(path).set(original); });
    let operation = (await getRestoreOperation(TEST_UID))!;
    await expect(resumeReplace(operation, backup, TEST_UID)).rejects.toThrow('SNAPSHOT_SOURCE_COUNT_MISMATCH');
    operation = (await getRestoreOperation(TEST_UID))!;
    await expect(rollbackReplace(operation, TEST_UID)).rejects.toThrow('SNAPSHOT_SOURCE_COUNT_MISMATCH');
    expect(await getRestoreOperation(TEST_UID)).toEqual(operation);
    expect((await getDoc(doc(enforcedFirestore(), path))).data()).toEqual(original);
  });

  it.each(['same-ID', 'legacy-only', 'soft-deleted', 'receipt'] as const)(
    'refuses direct rollback of an unmodified ledger with an omitted %s row',
    async (kind) => {
      const backup = createTestBackup({ numExpenses: 1 });
      const existing = { ...backup.expenses[0], id: 'existing', note: 'Captured original', updatedAt: 1000 };
      const col = `users/${TEST_UID}/expenses`;
      const db = enforcedFirestore();
      await setDoc(doc(db, 'users', TEST_UID, 'categories', backup.categories[0].id), {
        ...backup.categories[0], updatedAt: 1000,
      });
      await setDoc(doc(db, col, existing.id), existing);
      await expect(executeReplace(backup, TEST_UID, { failAfterSnapshot: true }))
        .rejects.toThrow('FAULT_INJECTED_AFTER_SNAPSHOT');
      const missing = {
        ...backup.expenses[0], id: kind === 'same-ID' ? backup.expenses[0].id : 'omitted',
        amount: kind === 'legacy-only' ? 0 : 17.21, note: 'Omitted original',
        ...(kind === 'soft-deleted' ? { deleted: true } : {}),
      };
      const { occurrenceKey, receiptId } = await import('@/services/recurrence');
      const { expenseDocumentId } = await import('@/utils/idempotency');
      const templateId = '697b91dc-93bc-409e-8dce-a781997acf98';
      const scheduledDate = '2026-01-01';
      const receiptPath = `users/${TEST_UID}/recurringOccurrences/${receiptId(templateId, scheduledDate)}`;
      const receipt = {
        templateId, scheduledDate, expenseId: await expenseDocumentId(occurrenceKey(templateId, scheduledDate)),
        createdAt: 1700000000000,
      };
      await rulesEnv().withSecurityRulesDisabled(async ctx => {
        if (kind === 'receipt') await ctx.firestore().doc(receiptPath).set(receipt);
        else await ctx.firestore().doc(`${col}/${missing.id}`).set(missing);
      });
      await recreateEnforcedFirestore();
      const restarted = enforcedFirestore();
      const operation = (await getRestoreOperation(TEST_UID))!;
      expect(operation).toMatchObject({ error: 'FAULT_INJECTED_AFTER_SNAPSHOT', snapshotMeta: { totalExpenses: 1 } });
      const outcome = await rollbackReplace(operation, TEST_UID).catch(error => error);
      const ledger = await getDocs(collection(restarted, col));
      expect(ledger.docs.map(row => row.data())).toEqual(kind === 'receipt' ? [existing] : [existing, missing]);
      if (kind === 'receipt') expect((await getDoc(doc(restarted, receiptPath))).data()).toEqual(receipt);
      expect(outcome).toBeInstanceOf(Error);
      expect(outcome.message).toMatch(/^SNAPSHOT_SOURCE_COUNT_MISMATCH:/);
      expect(await getRestoreOperation(TEST_UID)).toEqual(operation);
    },
  );

  it('refuses to seal a fresh capture that omitted a server expense', async () => {
    const backup = createTestBackup({ numExpenses: 1 });
    const original = { ...backup.expenses[0], note: 'Source row missing from the capture query' };
    const path = `users/${TEST_UID}/expenses/${original.id}`;
    await expect(executeReplace(backup, TEST_UID, {
      async afterCapturePage(cursor) {
        if (cursor.stage !== 'receipts') return;
        await rulesEnv().withSecurityRulesDisabled(async ctx => { await ctx.firestore().doc(path).set(original); });
      },
    })).rejects.toThrow('SNAPSHOT_SOURCE_COUNT_MISMATCH');
    expect(await getRestoreOperation(TEST_UID)).toMatchObject({ phase: 'ROLLED_BACK' });
    expect((await getDoc(doc(enforcedFirestore(), path))).data()).toEqual(original);
  });

  it('uses the server expense checkpoint when rollback is selected from an older journal view', async () => {
    const backup = createTestBackup({ numExpenses: 1 });
    const db = enforcedFirestore();
    const category = backup.categories[0];
    await setDoc(doc(db, 'users', TEST_UID, 'categories', category.id), { ...category, updatedAt: 1000 });
    const original = {
      ...backup.expenses[0], id: 'legacy-original', amount: 27.1, note: 'Original in rollback', updatedAt: 1000,
    };
    const ref = doc(db, 'users', TEST_UID, 'expenses', original.id);
    await setDoc(ref, original);
    await expect(executeReplace(backup, TEST_UID, { failAfterSnapshot: true })).rejects.toThrow('FAULT_INJECTED_AFTER_SNAPSHOT');
    const selected = (await getRestoreOperation(TEST_UID))!;
    expect(selected.expenseCheckpoint).toBeUndefined();
    await expect(resumeReplace(selected, backup, TEST_UID, { failAfterExpenseDeleteBatch: 1 }))
      .rejects.toThrow('FAULT_INJECTED_AFTER_EXPENSE_DELETE_BATCH');
    expect((await getDoc(ref)).exists()).toBe(false);
    await rollbackReplace(selected, TEST_UID);
    expect((await getDoc(ref)).data()).toEqual({ ...original, updatedAt: expect.any(Number) });
  });

  it('refuses a changed file before taking a lease and resumes reordered equivalent input', async () => {
    const backup = createTestBackup({ numExpenses: 12 });
    await expect(executeReplace(backup, TEST_UID, { failDuringVerification: true }))
      .rejects.toThrow('FAULT_INJECTED_DURING_VERIFICATION');
    const operation = (await getRestoreOperation(TEST_UID))!;
    const changed = { ...backup, expenses: backup.expenses.map((row, i) => i ? row : { ...row, note: 'Changed' }) };
    await expect(resumeReplace(operation, changed, TEST_UID)).rejects.toThrow('FINGERPRINT_MISMATCH');
    expect(await getRestoreOperation(TEST_UID)).toEqual(operation);
    await expect(resumeReplace(operation, { ...backup, expenses: [...backup.expenses].reverse() }, TEST_UID))
      .resolves.toMatchObject({ success: true, phase: 'COMPLETED' });
  });

  it('rolls back a same-ID expense with its original financial and legacy fields', async () => {
    const db = enforcedFirestore();
    const backup = createTestBackup({ numExpenses: 1 });
    const category = backup.categories[0];
    await setDoc(doc(db, 'users', TEST_UID, 'categories', category.id), { ...category, updatedAt: 1000 });
    const original = {
      ...backup.expenses[0], amount: 12.34, note: 'Original Überweisung 💶',
      updatedAt: 1000, deleted: true, idempotencyKey: 'synthetic-request',
      cloudId: 'legacy-id', categoryCloudId: 0, receiptImagePath: 'synthetic/receipt.jpg',
    };
    const ref = doc(db, 'users', TEST_UID, 'expenses', original.id);
    await setDoc(ref, original);
    await expect(executeReplace(backup, TEST_UID, { failDuringVerification: true }))
      .rejects.toThrow('FAULT_INJECTED_DURING_VERIFICATION');
    expect((await getDoc(ref)).data()).toMatchObject({ amount: backup.expenses[0].amount });
    await rollbackReplace((await getRestoreOperation(TEST_UID))!, TEST_UID);
    expect((await getDoc(ref)).data()).toEqual({ ...original, updatedAt: expect.any(Number) });
  });

  it.each(['amount', 'categoryId', 'note', 'dateMillis', 'transactionType', 'survivor', 'missing'] as const)(
    'rejects incorrect %s at terminal verification and retains rollback',
    async (fault) => {
      const backup = createTestBackup({ numExpenses: 12 });
      const field = { amount: 125.99, categoryId: 'other', note: 'Wrong', dateMillis: 1700000012000, transactionType: 'income' };
      await expect(executeReplace(backup, TEST_UID, {
        async beforeIo(_kind, step) {
          if (step !== 'verify-replace') return;
          await rulesEnv().withSecurityRulesDisabled(async ctx => {
            const source = ctx.firestore().collection(`users/${TEST_UID}/expenses`);
            if (fault === 'missing') await source.doc('exp-11').delete();
            else if (fault === 'survivor') await source.doc('unexpected').set(backup.expenses[0]);
            else await source.doc('exp-0').update({ [fault]: field[fault] });
          });
        },
      })).rejects.toThrow('REPLACE_VERIFICATION_FAILED');
      const operation = await getRestoreOperation(TEST_UID);
      expect(operation).toMatchObject({ phase: 'FAILED_RECOVERABLE', failedFromPhase: 'VERIFYING' });
      expect((await readSafetySnapshot(TEST_UID)).expenses).toEqual([]);
      await rollbackReplace(operation!, TEST_UID);
      expect((await getDocs(collection(enforcedFirestore(), 'users', TEST_UID, 'expenses'))).empty).toBe(true);
    },
  );

  it('pauses ordinary writes while capturing and lets the owner cancel an unsealed capture', async () => {
    const db = enforcedFirestore();
    const backup = createTestBackup();
    const ref = doc(db, 'users', TEST_UID, 'categories', 'cat-food');
    await setDoc(ref, { ...backup.categories[0], updatedAt: 1000 });
    const update = () => setDoc(ref, { ...backup.categories[0], name: 'Owner edit', updatedAt: Date.now() });
    await expect(executeReplace(backup, TEST_UID, {
      async beforeIo(kind) {
        if (kind !== 'read') return;
        await expect(update()).rejects.toMatchObject({ code: 'permission-denied' });
        throw Object.assign(new Error('Synthetic read quota reached'), { code: 'resource-exhausted' });
      },
    })).rejects.toMatchObject({ code: 'resource-exhausted' });
    const op = (await getRestoreOperation(TEST_UID))!;
    expect(op).toMatchObject({ phase: 'FAILED_RECOVERABLE', failedFromPhase: 'PREPARING' });
    expect(op.snapshotMeta).toBeUndefined();
    await rollbackReplace(op, TEST_UID);
    await update();
    expect((await getDoc(ref)).data()?.name).toBe('Owner edit');
  });

  it.each(['read', 'write', 'delete'] as const)('keeps recovery available across repeated %s quota failures', async (kind) => {
    const db = enforcedFirestore();
    const backup = createTestBackup();
    await setDoc(doc(db, 'users', TEST_UID, 'categories', 'cat-food'), { ...backup.categories[0], updatedAt: 1000 });
    const original = doc(db, 'users', TEST_UID, 'expenses', 'original-quota-row');
    await setDoc(original, { ...backup.expenses[0], id: original.id, updatedAt: 1000 });
    const faults = {
      beforeIo(operationKind: string, checkpoint: string) {
        if (kind === operationKind && (kind !== 'write' || checkpoint === 'replace-expenses')) {
          throw Object.assign(new Error('Synthetic quota reached'), { code: 'resource-exhausted' });
        }
      },
    };
    await expect(executeReplace(backup, TEST_UID, faults)).rejects.toMatchObject({ code: 'resource-exhausted' });
    const first = (await getRestoreOperation(TEST_UID))!;
    expect(first.phase).toBe('FAILED_RECOVERABLE');
    if (kind !== 'read') {
      expect(first.snapshotMeta).toBeDefined();
      await expect(setDoc(original, { ...backup.expenses[0], id: original.id, updatedAt: Date.now() }))
        .rejects.toMatchObject({ code: 'permission-denied' });
    }
    await expect(resumeReplace(first, backup, TEST_UID, faults)).rejects.toMatchObject({ code: 'resource-exhausted' });
    const second = (await getRestoreOperation(TEST_UID))!;
    expect(second.operationId).toBe(first.operationId);
    expect(second.snapshotMeta).toEqual(first.snapshotMeta);
    expect(second.progress?.fencingToken).toBeGreaterThan(first.progress!.fencingToken!);
    await expect(resumeReplace(second, backup, TEST_UID)).resolves.toMatchObject({ phase: 'COMPLETED' });
    expect((await getDoc(original)).exists()).toBe(false);
    expect((await getDocs(collection(db, 'users', TEST_UID, 'expenses'))).size).toBe(backup.expenses.length);
  });

  it.each(['replace', 'rollback'] as const)('makes forward progress over three %s write-quota windows', async (direction) => {
    const db = enforcedFirestore();
    const backup = createTestBackup({ numExpenses: 15 });
    backup.categories = backup.expenses.map((expense, index) => {
      expense.categoryId = `quota-cat-${index}`;
      return { ...backup.categories[0], id: expense.categoryId, name: `Quota ${index}` };
    });
    const ordered = [...backup.expenses].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const rowRef = (id: string) => doc(db, 'users', TEST_UID, 'expenses', id);
    if (direction === 'rollback') {
      for (const [index, category] of backup.categories.entries()) {
        await setDoc(doc(db, 'users', TEST_UID, 'categories', category.id), { ...category, updatedAt: 1000 });
        const expense = { ...backup.expenses[index], amount: 1 };
        await setDoc(rowRef(expense.id), { ...expense, updatedAt: 1000 });
      }
      await expect(executeReplace(backup, TEST_UID, { failBeforePreferences: true })).rejects.toThrow(
        'FAULT_INJECTED_BEFORE_PREFERENCES',
      );
    }

    let firstRevision: number | undefined;
    for (let window = 0; window < 3; window++) {
      let batches = 0;
      const faults = {
        beforeIo(kind: string, checkpoint: string) {
          if (kind === 'write' && checkpoint === `${direction}-expenses` && ++batches > 1) {
            throw Object.assign(new Error('Synthetic quota reached'), { code: 'resource-exhausted' });
          }
        },
      };
      const operation = await getRestoreOperation(TEST_UID);
      const attempt = direction === 'rollback' && operation
        ? rollbackReplace(operation, TEST_UID, faults)
        : operation ? resumeReplace(operation, backup, TEST_UID, faults) : executeReplace(backup, TEST_UID, faults);
      if (window < 2) await expect(attempt).rejects.toMatchObject({ code: 'resource-exhausted' });
      else await attempt;
      const revision = (await getDoc(rowRef(backup.expenses[0].id))).data()?.updatedAt;
      if (window === 0) firstRevision = revision;
      expect(firstRevision).toEqual(expect.any(Number));
      expect(revision).toBe(firstRevision);
      expect((await getDoc(rowRef(ordered[window * 7].id))).data()?.amount)
        .toBe(direction === 'rollback' ? 1 : ordered[window * 7].amount);
    }
    expect((await getRestoreOperation(TEST_UID))?.phase).toBe(direction === 'rollback' ? 'ROLLED_BACK' : 'COMPLETED');
  });

  it.each(process.env.RUN_LARGE_RESTORE === '1' ? [10_000, 30_000] : [1_200])(
    'converges with smaller read windows and independent mutation budgets on %i rows',
    async (rowCount) => {
      const backup = createTestBackup({ numExpenses: 801, prefix: 'target' });
      const originalId = (i: number) => `original-${String(i).padStart(6, '0')}`;
      await rulesEnv().withSecurityRulesDisabled(async context => {
        const fixture = context.firestore();
        await fixture.doc(`users/${TEST_UID}/categories/cat-food`).set({ ...backup.categories[0], updatedAt: 1000 });
        for (let first = 0; first < rowCount; first += 400) {
          const batch = fixture.batch();
          for (let i = first; i < Math.min(rowCount, first + 400); i++) {
            const id = originalId(i);
            batch.set(fixture.doc(`users/${TEST_UID}/expenses/${id}`), {
              ...backup.expenses[0], id, note: 'Sicherheitskopie 会計 🧾', updatedAt: 1000,
            });
          }
          await batch.commit();
        }
      });

      const capture = restoreQuotaWindow({ read: 0, write: 0, delete: 0 });
      await expect(executeReplace(backup, TEST_UID, { ...capture.faults, failAfterSnapshot: true }))
        .rejects.toThrow('FAULT_INJECTED_AFTER_SNAPSHOT');
      expect(capture.delivered).toBe(rowCount);

      const journal = async () => (await getRestoreOperation(TEST_UID))!;
      const resume = async (window: ReturnType<typeof restoreQuotaWindow>) =>
        resumeReplace(await journal(), backup, TEST_UID, window.faults);
      const readCap = rowCount < 10_000 ? 400 : 4_000;
      const firstReadWindow = restoreQuotaWindow({ read: readCap, write: 500, delete: rowCount });
      await expect(resume(firstReadWindow)).rejects.toThrow('Synthetic read quota exhausted');
      const firstCheckpoint = (await journal()).expenseCheckpoint;
      expect(firstCheckpoint).toEqual({ direction: 'replace', stage: 'scan', afterId: originalId(readCap - 1) });
      expect(firstReadWindow.delivered).toBe(readCap);
      const noDeletes = restoreQuotaWindow({ read: 800, write: 500, delete: 0 });
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(resume(noDeletes)).rejects.toThrow('Synthetic delete quota exhausted');
        expect((await journal()).expenseCheckpoint).toEqual(firstCheckpoint);
      }

      // Recreate the actual SDK instance with an empty memory cache before reading the cursor.
      await recreateEnforcedFirestore();
      const totals = { delivered: firstReadWindow.delivered + noDeletes.delivered,
        writes: firstReadWindow.charged.write, deletes: firstReadWindow.charged.delete };
      let windows = 0;
      for (let finished = false; !finished && windows < 30;) {
        const budget = restoreQuotaWindow({ read: readCap, write: 401, delete: readCap });
        windows++;
        try {
          finished = (await resume(budget)).phase === 'COMPLETED';
        } catch (error) {
          expect(error).toMatchObject({ code: 'resource-exhausted' });
        }
        totals.delivered += budget.delivered;
        totals.writes += budget.charged.write;
        totals.deletes += budget.charged.delete;
      }
      expect(windows).toBeGreaterThan(1);
      expect((await journal()).phase).toBe('COMPLETED');
      expect(totals.deletes).toBe(rowCount);
      const remaining = await getDocs(collection(enforcedFirestore(), 'users', TEST_UID, 'expenses'));
      expect(remaining.docs.map(row => ({ id: row.id, note: row.data().note }))).toEqual(
        [...backup.expenses].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
          .map(({ id, note }) => ({ id, note })),
      );
      await dismissCompletedOperation(TEST_UID);
      expect((await getDocs(collection(enforcedFirestore(), 'users', TEST_UID, 'restoreSnapshot'))).empty).toBe(true);
      if (rowCount >= 10_000) console.info('Expense checkpoint workload', { rowCount, windows, ...totals });
    }, 420_000,
  );

  it('resumes an acknowledged ledger checkpoint when the caller lost the response and failure write', async () => {
    const backup = createTestBackup({ numExpenses: 401 });
    await expect(executeReplace(backup, TEST_UID, {
      afterExpenseCommit(checkpoint) {
        if (checkpoint.stage === 'upsert' && checkpoint.nextBatch === 1) throw new Error('Synthetic acknowledgement lost');
      },
      beforeIo(_kind, step) {
        if (step === 'record-replace-failure') throw quotaExhausted('write');
      },
    })).rejects.toThrow('Synthetic acknowledgement lost');
    let op = (await getRestoreOperation(TEST_UID))!;
    expect(op).toMatchObject({ phase: 'APPLYING', expenseCheckpoint: { stage: 'upsert', nextBatch: 1 } });
    await expect(resumeReplace(op, backup, TEST_UID)).rejects.toThrow('CONCURRENT_OPERATION_LEASE_ACTIVE');
    await rulesEnv().withSecurityRulesDisabled(async context => {
      await context.firestore().doc(`users/${TEST_UID}/meta/restoreOperation`)
        .update({ 'progress.leaseExpiresAt': 1 });
    });
    await recreateEnforcedFirestore();
    op = (await getRestoreOperation(TEST_UID))!;
    const finalWindow = restoreQuotaWindow({ read: 1, write: 2, delete: 0 });
    await expect(resumeReplace(op, backup, TEST_UID, finalWindow.faults)).resolves.toMatchObject({ phase: 'COMPLETED' });
    expect(finalWindow.charged).toEqual({ read: 1, write: 2, delete: 0 });
  });

  it('replays a partial Merge without rereading or rewriting the committed expense batch', async () => {
    const backup = createTestBackup({ numExpenses: 401 });
    await expect(restoreBackup(backup, TEST_UID, {
      afterExpenseBatch() { throw quotaExhausted('write'); },
    })).rejects.toMatchObject({ code: 'resource-exhausted' });
    const expenses = collection(enforcedFirestore(), 'users', TEST_UID, 'expenses');
    expect((await getDocs(expenses)).size).toBe(400);
    const first = (await getDocs(expenses)).docs[0];
    const initialRevision = first.data().updatedAt;
    await recreateEnforcedFirestore();
    const resumedReads: string[] = [];
    await expect(restoreBackup({ ...backup, expenses: [...backup.expenses].reverse() }, TEST_UID, {
      beforeExpenseRead(ids) {
        resumedReads.push(...ids);
        if (resumedReads.length > 1) throw quotaExhausted('read');
      },
    })).resolves.toMatchObject({ expensesRestored: 401 });
    expect(resumedReads).toHaveLength(1);
    const resumedExpenses = collection(enforcedFirestore(), 'users', TEST_UID, 'expenses');
    expect((await getDoc(doc(resumedExpenses, first.id))).data()?.updatedAt).toBe(initialRevision);
    expect((await getDocs(resumedExpenses)).size).toBe(401);
  });

  it('resumes post-expense Merge phases (budgets, recurring templates, and receipts) without repeating committed steps', async () => {
    const { occurrenceKey, receiptId } = await import('@/services/recurrence');
    const { expenseDocumentId } = await import('@/utils/idempotency');
    const base = createTestBackup({ numExpenses: 1 });
    const now = Date.now() - 10_000;
    const tplAId = '00000000-0000-4000-8000-000000000001';
    const tplBId = '00000000-0000-4000-8000-000000000002';
    const receiptA = {
      id: receiptId(tplAId, '2026-01-01'), templateId: tplAId, scheduledDate: '2026-01-01',
      expenseId: await expenseDocumentId(occurrenceKey(tplAId, '2026-01-01')), createdAt: now,
    };
    const receiptB = {
      id: receiptId(tplBId, '2026-02-01'), templateId: tplBId, scheduledDate: '2026-02-01',
      expenseId: await expenseDocumentId(occurrenceKey(tplBId, '2026-02-01')), createdAt: now,
    };
    const backup = {
      ...base,
      schemaVersion: 3 as const,
      categories: [
        { ...base.categories[0], id: 'cat-a', name: 'A' },
        { ...base.categories[0], id: 'cat-b', name: 'B' },
      ],
      expenses: [{ ...base.expenses[0], categoryId: 'cat-a' }],
      categoryBudgets: [
        { categoryId: 'cat-b', monthlyLimit: 200, warningThresholdPercent: 80, updatedAt: now },
        { categoryId: 'cat-a', monthlyLimit: 100, warningThresholdPercent: 75, updatedAt: now },
      ],
      recurring: {
        templates: [
          { id: tplBId, amount: 25, categoryId: 'cat-b', note: 'B', transactionType: 'expense' as const, frequency: 'monthly' as const, interval: 1, startDate: '2026-02-01', endDate: null, timeZone: 'Europe/Berlin', enabled: true, nextIndex: 1, nextDate: '2026-03-01', createdAt: now, updatedAt: now },
          { id: tplAId, amount: 15, categoryId: 'cat-a', note: 'A', transactionType: 'expense' as const, frequency: 'monthly' as const, interval: 1, startDate: '2026-01-01', endDate: null, timeZone: 'Europe/Berlin', enabled: true, nextIndex: 1, nextDate: '2026-02-01', createdAt: now, updatedAt: now },
        ],
        receipts: [receiptB, receiptA],
      },
    };

    // 1. Interrupt after the first budget ('cat-a') commits.
    await expect(restoreBackup(backup, TEST_UID, {
      afterBudget(catId) { if (catId === 'cat-a') throw quotaExhausted('write'); },
    })).rejects.toMatchObject({ code: 'resource-exhausted' });
    const db1 = enforcedFirestore();
    const budgetARev = (await getDoc(doc(db1, 'users', TEST_UID, 'categoryBudgets', 'cat-a'))).data()?.updatedAt;
    expect(typeof budgetARev).toBe('number');
    expect((await getDoc(doc(db1, 'users', TEST_UID, 'categoryBudgets', 'cat-b'))).exists()).toBe(false);

    // 2. Recreate SDK and interrupt after the first recurring template commits.
    await recreateEnforcedFirestore();
    const step2Budgets: string[] = [];
    let step2ExpenseReads = 0;
    await expect(restoreBackup(backup, TEST_UID, {
      beforeExpenseRead() { step2ExpenseReads += 1; },
      afterBudget(catId) { step2Budgets.push(catId); },
      afterTemplate(tplId) { if (tplId === tplAId) throw quotaExhausted('write'); },
    })).rejects.toMatchObject({ code: 'resource-exhausted' });
    expect(step2ExpenseReads).toBe(0);
    expect(step2Budgets).toEqual(['cat-b']);
    const db2 = enforcedFirestore();
    expect((await getDoc(doc(db2, 'users', TEST_UID, 'categoryBudgets', 'cat-a'))).data()?.updatedAt).toBe(budgetARev);
    const tplARev = (await getDoc(doc(db2, 'users', TEST_UID, 'recurringTransactions', tplAId))).data()?.updatedAt;
    expect(typeof tplARev).toBe('number');
    expect((await getDoc(doc(db2, 'users', TEST_UID, 'recurringTransactions', tplBId))).exists()).toBe(false);

    // 3. Recreate SDK and finish remaining template, receipt batch, and preferences.
    await recreateEnforcedFirestore();
    const step3Budgets: string[] = [];
    const step3Templates: string[] = [];
    const step3Receipts: string[][] = [];
    let step3ExpenseReads = 0;
    await expect(restoreBackup(backup, TEST_UID, {
      beforeExpenseRead() { step3ExpenseReads += 1; },
      afterBudget(catId) { step3Budgets.push(catId); },
      afterTemplate(tplId) { step3Templates.push(tplId); },
      afterReceiptBatch(ids) { step3Receipts.push([...ids]); },
    })).resolves.toMatchObject({ success: true, preferencesRestored: true });
    expect(step3ExpenseReads).toBe(0);
    expect(step3Budgets).toEqual([]);
    expect(step3Templates).toEqual([tplBId]);
    expect(step3Receipts).toEqual([[receiptA.id, receiptB.id].sort()]);
    const db3 = enforcedFirestore();
    expect((await getDoc(doc(db3, 'users', TEST_UID, 'recurringTransactions', tplAId))).data()?.updatedAt).toBe(tplARev);
    expect((await getDoc(doc(db3, 'users', TEST_UID, 'recurringTransactions', tplBId))).exists()).toBe(true);
    expect((await getDoc(doc(db3, 'users', TEST_UID, 'recurringOccurrences', receiptA.id))).exists()).toBe(true);
    expect((await getDoc(doc(db3, 'users', TEST_UID, 'recurringOccurrences', receiptB.id))).exists()).toBe(true);
    expect((await getDoc(doc(db3, 'users', TEST_UID, 'meta', 'mergeProgress'))).exists()).toBe(false);
  });

  it('resumes an unsealed capture at the saved document ID after a restart', async () => {
    const db = enforcedFirestore();
    const backup = createTestBackup({ numExpenses: 1 });
    const original = createTestBackup({ numExpenses: 301 });
    const expenses = collection(db, 'users', TEST_UID, 'expenses');
    await setDoc(doc(db, 'users', TEST_UID, 'categories', original.categories[0].id), {
      ...original.categories[0], updatedAt: 1000,
    });
    const batch = writeBatch(db);
    for (const row of original.expenses) batch.set(doc(expenses, row.id), { ...row, note: '界'.repeat(1500), updatedAt: 1000 });
    await batch.commit();
    let reads = 0;
    await expect(executeReplace(backup, TEST_UID, {
      onExpenseRead(count) { reads += count; },
      afterCapturePage() { throw quotaExhausted('read'); },
    })).rejects.toMatchObject({ code: 'resource-exhausted' });
    const paused = (await getRestoreOperation(TEST_UID))!;
    expect(paused.phase).toBe('FAILED_RECOVERABLE');
    expect(paused.captureCheckpoint).toMatchObject({ stage: 'expenses', expenseRows: 300, expenseChunks: 2 });
    expect(paused.captureCheckpoint!.tail).toBeGreaterThan(0);
    expect(paused.snapshotMeta).toBeUndefined();
    expect(reads).toBe(300);
    await expect(updateDoc(doc(expenses, original.expenses[0].id), { note: 'Must stay stable' }))
      .rejects.toMatchObject({ code: 'permission-denied' });

    await recreateEnforcedFirestore();
    const cursors: (string | undefined)[] = [];
    await expect(resumeReplace(paused, backup, TEST_UID, {
      beforeCapturePage(stage, afterId) { if (stage === 'expenses') cursors.push(afterId); },
      onExpenseRead(count) { reads += count; },
      failAfterSnapshot: true,
    })).rejects.toThrow('FAULT_INJECTED_AFTER_SNAPSHOT');
    expect(cursors).toEqual([paused.captureCheckpoint!.afterId]);
    expect(reads).toBe(301);
    const sealed = (await getRestoreOperation(TEST_UID))!;
    expect(sealed.snapshotMeta?.totalExpenses).toBe(301);
    expect(sealed.captureCheckpoint).toBeUndefined();
    expect((await readSafetySnapshot(TEST_UID, sealed.snapshotMeta)).expenses.map(row => row.id).sort())
      .toEqual(original.expenses.map(row => row.id).sort());
  });

  it('rejects stale queued creates and edits after recovery even when the row revision survived', async () => {
    const db = enforcedFirestore();
    const offline = rulesEnv().authenticatedContext(TEST_UID, { email_verified: true }).firestore();
    const backup = createTestBackup({ numExpenses: 1 });
    const [row] = backup.expenses;
    const revision = Date.now() - 10_000;
    const path = ['users', TEST_UID, 'expenses'];
    await setDoc(doc(db, 'users', TEST_UID, 'categories', row.categoryId), { ...backup.categories[0], updatedAt: revision });
    await setDoc(doc(db, path.join('/'), row.id), { ...row, updatedAt: revision });
    await disableNetwork(offline);
    const queued = Promise.allSettled([
      setDoc(doc(offline, path.join('/'), 'offline-created'), {
        ...row, id: 'offline-created', updatedAt: revision, writeFence: expenseWriteFence(''),
      }),
      setDoc(doc(offline, path.join('/'), 'legacy-created'), { ...row, id: 'legacy-created', updatedAt: revision }),
      updateDoc(doc(offline, path.join('/'), row.id), {
        note: 'Queued before recovery', updatedAt: revision, writeFence: expenseWriteFence(''),
      }),
      updateDoc(doc(offline, path.join('/'), row.id), { note: 'Queued by legacy client', updatedAt: revision }),
    ]);
    try {
      await expect(executeReplace(backup, TEST_UID, { failAfterSnapshot: true })).rejects.toThrow('FAULT_INJECTED_AFTER_SNAPSHOT');
      await resumeReplace((await getRestoreOperation(TEST_UID))!, backup, TEST_UID);
      expect((await getDoc(doc(db, path.join('/'), row.id))).data()?.updatedAt).toBe(revision);
    } finally {
      await enableNetwork(offline);
    }
    expect(await queued).toEqual(Array.from({ length: 4 }, () => ({
      status: 'rejected', reason: expect.objectContaining({ code: 'permission-denied' }),
    })));
    expect((await getDoc(doc(db, path.join('/'), 'offline-created'))).exists()).toBe(false);
    expect((await getDoc(doc(db, path.join('/'), 'legacy-created'))).exists()).toBe(false);
    const restored = doc(db, path.join('/'), row.id);
    expect((await getDoc(restored)).data()?.note).toBe(row.note);
    await expenseRepository.updateExpense({ ...row, note: 'Current edit' });
    const created = await expenseRepository.insertExpense({ ...row, note: 'Current create' });
    expect((await getDoc(doc(db, path.join('/'), created))).data()?.note).toBe('Current create');
    await expect(updateDoc(restored, { note: 'Legacy patch inheriting current fence' })).rejects.toMatchObject({ code: 'permission-denied' });
    expect((await getDoc(restored)).data()?.note).toBe('Current edit');
  });

  it('rejects a stale offline ledger write after reconnect and permits reauthenticated account deletion', async () => {
    const database = enforcedFirestore();
    const backup = createTestBackup();
    const row = doc(database, 'users', TEST_UID, 'expenses', backup.expenses[0].id);
    await expect(executeReplace(backup, TEST_UID, { failDuringVerification: true }))
      .rejects.toThrow('FAULT_INJECTED_DURING_VERIFICATION');
    let queuedEdit: Promise<void>;
    await disableNetwork(database);
    try {
      queuedEdit = setDoc(row, { ...backup.expenses[0], note: 'Offline edit', updatedAt: Date.now() });
      void queuedEdit.catch(() => {});
    } finally {
      await enableNetwork(database);
    }
    await expect(queuedEdit).rejects.toMatchObject({ code: 'permission-denied' });
    expect((await getDoc(row)).data()?.note).toBe(backup.expenses[0].note);

    const deletion = rulesEnv().authenticatedContext(TEST_UID, {
      email_verified: true, auth_time: Math.floor(Date.now() / 1000),
    }).firestore();
    const marker = doc(deletion, 'users', TEST_UID, 'meta', 'accountDeletion');
    await setDoc(marker, { pendingDeletion: true, state: 'deleting', startedAt: Date.now() });
    await expenseRepository.deleteAllUserData();
    expect((await getDoc(marker)).data()?.pendingDeletion).toBe(true);
    expect(await getRestoreOperation(TEST_UID)).toBeNull();
    expect((await getDocs(collection(database, 'users', TEST_UID, 'restoreSnapshot'))).empty).toBe(true);
    expect((await getDocs(collection(database, 'users', TEST_UID, 'expenses'))).empty).toBe(true);
  });

  it('lets only one independent SDK transaction claim PREPARING and accepts legacy journal writes', async () => {
    const first = rulesEnv().authenticatedContext(TEST_UID, { email_verified: true }).firestore();
    const second = rulesEnv().authenticatedContext(TEST_UID, { email_verified: true }).firestore();
    const claim = { phase: 'PREPARING', platform: 'web', fingerprint: 'legacy-fixture' } as const;
    const outcomes = await Promise.allSettled([
      acquireRecoveryLease(first, TEST_UID, 'tab-1', false, claim),
      acquireRecoveryLease(second, TEST_UID, 'tab-2', false, claim),
    ]);
    expect(outcomes.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.find(result => result.status === 'rejected')).toMatchObject({
      reason: expect.objectContaining({ message: expect.stringContaining('CONCURRENT_OPERATION_LEASE_ACTIVE') }),
    });
    const operation = (await getRestoreOperation(TEST_UID))!;
    expect(operation).toMatchObject({ phase: 'PREPARING', progress: { fencingToken: 1 } });
    expect(operation.expenseCheckpoint).toBeUndefined();
  });

  it('rejects an older queued field update and a legacy hard delete after Replace', async () => {
    const database = enforcedFirestore();
    const offline = rulesEnv().authenticatedContext(TEST_UID, { email_verified: true }).firestore();
    const backup = createTestBackup();
    const [updated, deleted] = backup.expenses;
    const previousRevision = Date.now() - 10_000;
    const expenses = collection(database, 'users', TEST_UID, 'expenses');
    await setDoc(doc(database, 'users', TEST_UID, 'categories', updated.categoryId), {
      ...backup.categories[0], updatedAt: previousRevision,
    });
    await Promise.all(backup.expenses.map(row =>
      setDoc(doc(expenses, row.id), { ...row, note: 'Before Replace', updatedAt: previousRevision }),
    ));
    await disableNetwork(offline);
    const edit = updateDoc(doc(offline, 'users', TEST_UID, 'expenses', updated.id), {
      note: 'Old queued update', updatedAt: previousRevision,
    });
    const remove = deleteDoc(doc(offline, 'users', TEST_UID, 'expenses', deleted.id));
    const queued = Promise.allSettled([edit, remove]);
    try {
      await expect(executeReplace(backup, TEST_UID)).resolves.toMatchObject({ phase: 'COMPLETED' });
    } finally {
      await enableNetwork(offline);
    }
    expect(await queued).toMatchObject([
      { status: 'rejected', reason: { code: 'permission-denied' } },
      { status: 'rejected', reason: { code: 'permission-denied' } },
    ]);
    expect((await getDoc(doc(expenses, updated.id))).data()?.note).toBe(updated.note);
    expect((await getDoc(doc(expenses, deleted.id))).data()?.note).toBe(deleted.note);
  });

  it('rejects an offline delete from the previous generation even when Replace kept the expense revision', async () => {
    const database = enforcedFirestore();
    const offline = rulesEnv().authenticatedContext(TEST_UID, { email_verified: true }).firestore();
    const backup = createTestBackup({ numExpenses: 1 });
    const [row] = backup.expenses;
    const expense = (db: Firestore) => doc(db, 'users', TEST_UID, 'expenses', row.id);
    const originalRevision = Date.now() - 10_000;
    await setDoc(doc(database, 'users', TEST_UID, 'categories', row.categoryId), {
      ...backup.categories[0], updatedAt: originalRevision,
    });
    await setDoc(expense(database), { ...row, updatedAt: originalRevision });
    await expect(deleteDoc(expense(database))).rejects.toMatchObject({ code: 'permission-denied' });
    await getDoc(expense(offline));
    await disableNetwork(offline);
    expenseClient = offline;
    vi.stubGlobal('navigator', { onLine: false });
    try {
      await expect(expenseRepository.deleteExpense(row.id)).resolves.toMatchObject({ id: row.id });
      expect((await getDocFromCache(expense(offline))).data()).toMatchObject({ deleted: true });
    } finally {
      expenseClient = undefined;
      vi.unstubAllGlobals();
    }

    await expect(executeReplace(backup, TEST_UID, { failAfterSnapshot: true }))
      .rejects.toThrow('FAULT_INJECTED_AFTER_SNAPSHOT');
    const pending = (await getRestoreOperation(TEST_UID))!;
    await expect(resumeReplace(pending, backup, TEST_UID)).resolves.toMatchObject({ phase: 'COMPLETED' });
    await dismissCompletedOperation(TEST_UID);
    expect(await getRestoreOperation(TEST_UID)).toMatchObject({ operationId: pending.operationId, dismissed: true });
    await enableNetwork(offline);
    await waitForPendingWrites(offline);
    expect((await getDoc(expense(database))).data()).toMatchObject({ note: row.note, updatedAt: originalRevision });
    expect((await getDoc(expense(database))).data()?.deleted).toBeUndefined();
    const generation = `${pending.operationId}:COMPLETED`;
    for (const deleteFence of [{ generation, revision: originalRevision - 1 }, { generation }]) {
      await expect(updateDoc(expense(database), { deleted: true, deleteFence }))
        .rejects.toMatchObject({ code: 'permission-denied' });
    }

    await getDoc(doc(offline, 'users', TEST_UID, 'meta', 'restoreOperation'));
    await getDoc(expense(offline));
    await disableNetwork(offline);
    expenseClient = offline;
    vi.stubGlobal('navigator', { onLine: false });
    try {
      await expect(expenseRepository.deleteExpense(row.id)).resolves.toMatchObject({ id: row.id });
    } finally {
      expenseClient = undefined;
      vi.unstubAllGlobals();
      await enableNetwork(offline);
    }
    await waitForPendingWrites(offline);
    expect((await getDoc(expense(database))).data()).toMatchObject({
      deleted: true, deleteFence: { generation, revision: originalRevision },
    });
    await restoreBackup(backup, TEST_UID);
    expect((await getDoc(expense(database))).data()).not.toHaveProperty('deleteFence');
    expect((await getDoc(expense(database))).data()).not.toHaveProperty('deleted');
    await expenseRepository.deleteExpense(row.id);
    await expenseRepository.deleteCategory(row.categoryId);
    expect((await getDoc(doc(database, 'users', TEST_UID, 'categories', row.categoryId))).exists()).toBe(false);
  });

  it('resumes rollback finalization without rereading completed snapshot entries', async () => {
    const backup = createTestBackup();
    await expect(executeReplace(backup, TEST_UID, { failBeforePreferences: true }))
      .rejects.toThrow('FAULT_INJECTED_BEFORE_PREFERENCES');
    await expect(rollbackReplace((await getRestoreOperation(TEST_UID))!, TEST_UID, {
      beforeIo(kind, step) {
        if (kind === 'write' && step === 'complete-rollback') throw quotaExhausted('write');
      },
    })).rejects.toMatchObject({ code: 'resource-exhausted' });
    const pending = (await getRestoreOperation(TEST_UID))!;
    expect(pending.expenseCheckpoint).toEqual({ direction: 'rollback', stage: 'done' });
    let metadataReads = 0;
    await rollbackReplace(pending, TEST_UID, {
      beforeIo(kind, step) {
        if (kind !== 'read') return;
        if (step === 'rollback-snapshot-metadata') metadataReads++;
        else throw quotaExhausted('read');
      },
    });
    expect(metadataReads).toBe(1);
    expect((await getRestoreOperation(TEST_UID))?.phase).toBe('ROLLED_BACK');
  });

  it('stops Replace batches when account deletion starts and rejects a retry after the drain', async () => {
    const backup = createTestBackup({ numExpenses: 401 });
    const deletion = rulesEnv().authenticatedContext(TEST_UID, {
      email_verified: true, auth_time: Math.floor(Date.now() / 1000),
    }).firestore();
    const marker = doc(deletion, 'users', TEST_UID, 'meta', 'accountDeletion');
    await expect(executeReplace(backup, TEST_UID, {
      async afterExpenseCommit(checkpoint) {
        if (checkpoint.stage === 'upsert' && checkpoint.nextBatch === 1) {
          await setDoc(marker, { pendingDeletion: true, state: 'deleting', startedAt: Date.now() });
        }
      },
    })).rejects.toMatchObject({ code: 'permission-denied' });
    const interrupted = (await getRestoreOperation(TEST_UID))!;
    expect(interrupted.expenseCheckpoint).toEqual({ direction: 'replace', stage: 'upsert', nextBatch: 1 });
    await expenseRepository.deleteAllUserData();
    await expect(resumeReplace(interrupted, backup, TEST_UID)).rejects.toThrow();
    expect((await getDoc(marker)).data()?.pendingDeletion).toBe(true);
    expect((await getDocs(collection(enforcedFirestore(), 'users', TEST_UID, 'expenses'))).empty).toBe(true);
  });

  it.each([
    ['read', 'verify-replace'],
    ['write', 'replace-budgets'],
    ['write', 'complete-replace'],
  ] as const)('keeps the snapshot when quota rejects %s at %s', async (kind, checkpoint) => {
    const backup = createTestBackup();
    await expect(executeReplace(backup, TEST_UID, {
      beforeIo(operation, step) {
        if (operation === kind && step === checkpoint) {
          throw Object.assign(new Error('Synthetic quota reached'), { code: 'resource-exhausted' });
        }
      },
    })).rejects.toMatchObject({ code: 'resource-exhausted' });
    const operation = (await getRestoreOperation(TEST_UID))!;
    expect(operation).toMatchObject({ phase: 'FAILED_RECOVERABLE', snapshotMeta: { totalExpenses: 0 } });
    await rollbackReplace(operation, TEST_UID);
    expect((await getRestoreOperation(TEST_UID))?.phase).toBe('ROLLED_BACK');
  });

  it('resumes when the operation revision is ahead of the recovery device clock', async () => {
    const backup = createTestBackup();
    await expect(executeReplace(backup, TEST_UID, { failAfterSnapshot: true }))
      .rejects.toThrow('FAULT_INJECTED_AFTER_SNAPSHOT');
    const future = Date.now() + 120_000;
    await rulesEnv().withSecurityRulesDisabled(async context => {
      await setDoc(doc(context.firestore(), 'users', TEST_UID, 'meta', 'restoreOperation'),
        { updatedAt: future }, { merge: true });
    });
    const operation = (await getRestoreOperation(TEST_UID))!;
    await expect(resumeReplace(operation, backup, TEST_UID)).resolves.toMatchObject({ phase: 'COMPLETED' });
    expect((await getRestoreOperation(TEST_UID))?.updatedAt).toBeGreaterThan(future);
  });

  it.each([true, false])('restores the preference snapshot after a failed replace (original exists: %s)', async (hasPreferences) => {
    const ref = doc(enforcedFirestore(), 'users', TEST_UID, 'settings', 'preferences');
    const original = {
      currency: 'EUR', locale: 'en', themeMode: 'system', onboardingComplete: true,
      dailyReminder: false, reminderHour: 19, reminderMinute: 0, analyticsPeriod: 'this_month',
      monthlyBudget: null, updatedAt: Date.now(),
    };
    if (hasPreferences) await setDoc(ref, original);
    await expect(executeReplace(createTestBackup({ currency: 'USD' }), TEST_UID, { failDuringVerification: true }))
      .rejects.toThrow('FAULT_INJECTED_DURING_VERIFICATION');
    const beforeRollback = await getDoc(ref);
    expect(beforeRollback.exists()).toBe(hasPreferences);
    if (hasPreferences) expect(beforeRollback.data()).toEqual(original);

    // The durable fence prevents a new preference write during recovery.
    const liveRevision = Date.now() + 120_000;
    const legacyPreference = { ...original, currency: 'USD', updatedAt: liveRevision };
    await expect(setDoc(ref, legacyPreference)).rejects.toMatchObject({ code: 'permission-denied' });
    // Seed legacy state from before the fence to keep testing revision reconciliation.
    await rulesEnv().withSecurityRulesDisabled(async (ctx) => {
      await ctx.firestore().doc(`users/${TEST_UID}/settings/preferences`).set(legacyPreference);
    });
    const operation = await getRestoreOperation(TEST_UID);
    expect(operation?.phase).toBe('FAILED_RECOVERABLE');
    await rollbackReplace(operation!, TEST_UID);

    const restored = await getDoc(ref);
    expect(restored.exists()).toBe(hasPreferences);
    if (hasPreferences) {
      expect(restored.data()?.currency).toBe('EUR');
      expect(restored.data()?.updatedAt).toBeGreaterThan(liveRevision);
    }
    expect((await getRestoreOperation(TEST_UID))?.phase).toBe('ROLLED_BACK');
  });

  it('1. successful replace and 4. matching IDs updated correctly', async () => {
    const db = enforcedFirestore();

    // Seed existing server records
    await setDoc(doc(db, 'users', TEST_UID, 'categories', 'cat-food'), {
      name: 'Old Food',
      iconName: 'food',
      colorInt: -1,
      transactionType: 'expense',
      sortOrder: 0,
      updatedAt: 1000,
    });
    await setDoc(doc(db, 'users', TEST_UID, 'expenses', 'exp-0'), {
      amount: 5.0,
      dateMillis: 1700000000000,
      categoryId: 'cat-food',
      note: 'Old note',
      transactionType: 'expense',
      updatedAt: 1000,
    });

    const backup = createTestBackup({ numExpenses: 2, prefix: 'exp' });
    const result = await executeReplace(backup, TEST_UID);

    expect(result.success).toBe(true);
    expect(result.phase).toBe('COMPLETED');

    // Matching ID exp-0 is updated
    const exp0 = await getDoc(doc(db, 'users', TEST_UID, 'expenses', 'exp-0'));
    expect(exp0.exists()).toBe(true);
    expect(exp0.data()?.amount).toBe(10.5);
    expect(exp0.data()?.note).toBe('Expense exp 0');

    // New ID exp-1 is added
    const exp1 = await getDoc(doc(db, 'users', TEST_UID, 'expenses', 'exp-1'));
    expect(exp1.exists()).toBe(true);
  });

  it('2. same-state replace runs idempotently without duplicating', async () => {
    const db = enforcedFirestore();
    const backup = createTestBackup({ numExpenses: 2 });

    await executeReplace(backup, TEST_UID);
    await executeReplace(backup, TEST_UID);

    const allExpenses = await getDocs(collection(db, 'users', TEST_UID, 'expenses'));
    expect(allExpenses.size).toBe(2);

    const allCats = await getDocs(collection(db, 'users', TEST_UID, 'categories'));
    expect(allCats.size).toBe(1);
  });

  it('3. replace deletes current records absent from backup while preserving unrelated categories', async () => {
    const db = enforcedFirestore();

    // Pre-seed an unrelated expense and category
    await setDoc(doc(db, 'users', TEST_UID, 'categories', 'cat-old'), {
      name: 'Old Category',
      iconName: 'old',
      colorInt: -2,
      transactionType: 'expense',
      sortOrder: 1,
      updatedAt: 1000,
    });
    await setDoc(doc(db, 'users', TEST_UID, 'expenses', 'exp-stale'), {
      amount: 99.0,
      dateMillis: 1700000000000,
      categoryId: 'cat-old',
      note: 'Stale expense',
      transactionType: 'expense',
      updatedAt: 1000,
    });

    // Replace with backup that does NOT have exp-stale or cat-old
    const backup = createTestBackup({ numExpenses: 1, prefix: 'new-exp' });
    await executeReplace(backup, TEST_UID);

    // Stale expense was deleted
    const staleExp = await getDoc(doc(db, 'users', TEST_UID, 'expenses', 'exp-stale'));
    expect(staleExp.exists()).toBe(false);

    // New expense exists
    const newExp = await getDoc(doc(db, 'users', TEST_UID, 'expenses', 'new-exp-0'));
    expect(newExp.exists()).toBe(true);

    // Unrelated category is preserved (safe from breaking references)
    const oldCat = await getDoc(doc(db, 'users', TEST_UID, 'categories', 'cat-old'));
    expect(oldCat.exists()).toBe(true);
  });

  it('5. unrelated internal collections remain untouched', async () => {
    const db = enforcedFirestore();

    // Pre-seed dedupe marker in meta/dedupe
    await setDoc(doc(db, 'users', TEST_UID, 'meta', 'dedupe'), {
      categoriesDeduped: true,
      ranAt: Date.now(),
    });

    const backup = createTestBackup({ numExpenses: 1 });
    await executeReplace(backup, TEST_UID);

    const dedupeDoc = await getDoc(doc(db, 'users', TEST_UID, 'meta', 'dedupe'));
    expect(dedupeDoc.exists()).toBe(true);
    expect(dedupeDoc.data()?.categoriesDeduped).toBe(true);
  });

  it('6. category references remain valid and category type conflict is rejected', async () => {
    const db = enforcedFirestore();

    // Pre-seed cat-food as income
    await setDoc(doc(db, 'users', TEST_UID, 'categories', 'cat-food'), {
      name: 'Food',
      iconName: 'food',
      colorInt: -1,
      transactionType: 'income',
      sortOrder: 0,
      updatedAt: 1000,
    });

    const backup = createTestBackup({ numExpenses: 1, catId: 'cat-food' }); // backup has expense type
    await expect(executeReplace(backup, TEST_UID)).rejects.toThrow('REPLACE_PLAN_CONFLICTS');

    // The capture lease closed without leaving a snapshot or changing the ledger.
    const op = await getRestoreOperation(TEST_UID);
    expect(op?.phase).toBe('ROLLED_BACK');
    expect((await getDocs(collection(db, 'users', TEST_UID, 'restoreSnapshot'))).empty).toBe(true);
    expect((await getDoc(doc(db, 'users', TEST_UID, 'categories', 'cat-food'))).data()?.transactionType).toBe('income');
  });

  it('8. fault injection: failure after first destructive batch and 9. resume completes correctly', async () => {
    const db = enforcedFirestore();

    // Pre-seed initial state
    await setDoc(doc(db, 'users', TEST_UID, 'categories', 'cat-food'), {
      name: 'Food',
      iconName: 'food',
      colorInt: -1,
      transactionType: 'expense',
      sortOrder: 0,
      updatedAt: 1000,
    });
    await setDoc(doc(db, 'users', TEST_UID, 'expenses', 'exp-original'), {
      amount: 1.0,
      dateMillis: 1700000000000,
      categoryId: 'cat-food',
      note: 'Original',
      transactionType: 'expense',
      updatedAt: 1000,
    });

    const backup = createTestBackup({ numExpenses: 2, prefix: 'exp' });

    // Force failure after category batch
    await expect(
      executeReplace(backup, TEST_UID, { failAfterCategoryBatch: 1 }),
    ).rejects.toThrow('FAULT_INJECTED_AFTER_CATEGORY_BATCH');

    // Journal records FAILED_RECOVERABLE
    const op = await getRestoreOperation(TEST_UID);
    expect(op).not.toBeNull();
    expect(op?.phase).toBe('FAILED_RECOVERABLE');

    // Snapshot was preserved
    const snapshot = await readSafetySnapshot(TEST_UID);
    expect(snapshot.expenses.length).toBe(1);
    expect(snapshot.expenses[0].id).toBe('exp-original');

    // Now resume replacement
    const resumedResult = await resumeReplace(op!, backup, TEST_UID);
    expect(resumedResult.success).toBe(true);
    expect(resumedResult.phase).toBe('COMPLETED');

    // Final state matches backup: exp-0 and exp-1 exist, exp-original is deleted
    const exp0 = await getDoc(doc(db, 'users', TEST_UID, 'expenses', 'exp-0'));
    const exp1 = await getDoc(doc(db, 'users', TEST_UID, 'expenses', 'exp-1'));
    const expOrig = await getDoc(doc(db, 'users', TEST_UID, 'expenses', 'exp-original'));

    expect(exp0.exists()).toBe(true);
    expect(exp1.exists()).toBe(true);
    expect(expOrig.exists()).toBe(false);
  });

  it('10. rollback restores original state, 11. can resume after interruption, and 12. rollback run twice is safe', async () => {
    const db = enforcedFirestore();

    // Pre-seed original account state
    await setDoc(doc(db, 'users', TEST_UID, 'categories', 'cat-food'), {
      name: 'Original Food',
      iconName: 'food',
      colorInt: -100,
      transactionType: 'expense',
      sortOrder: 0,
      updatedAt: 1000,
    });
    await setDoc(doc(db, 'users', TEST_UID, 'expenses', 'exp-original'), {
      amount: 42.0,
      dateMillis: 1700000000000,
      categoryId: 'cat-food',
      note: 'Crucial original expense',
      transactionType: 'expense',
      updatedAt: 1000,
      cloudId: 'legacy-c1',
      categoryCloudId: 'cat-legacy',
      receiptImagePath: '/path/to/img.jpg',
    });

    const backup = createTestBackup({ numExpenses: 2, prefix: 'new' });

    // Inject failure after expense upsert
    await expect(
      executeReplace(backup, TEST_UID, { failAfterExpenseUpsertBatch: 1 }),
    ).rejects.toThrow('FAULT_INJECTED_AFTER_EXPENSE_UPSERT_BATCH');

    let op = await getRestoreOperation(TEST_UID);
    expect(op?.phase).toBe('FAILED_RECOVERABLE');

    // Test interrupted rollback: inject failure during rollback
    await expect(
      rollbackReplace(op!, TEST_UID, { failDuringRollback: true }),
    ).rejects.toThrow('FAULT_INJECTED_DURING_ROLLBACK');

    // Re-fetch op and run rollback again to completion (idempotent rollback resume)
    op = await getRestoreOperation(TEST_UID);
    await rollbackReplace(op!, TEST_UID);

    // Verify rollback fully restored original expense and removed the partial backup expenses
    const origExp = await getDoc(doc(db, 'users', TEST_UID, 'expenses', 'exp-original'));
    expect(origExp.exists()).toBe(true);
    expect(origExp.data()?.amount).toBe(42.0);
    expect(origExp.data()?.cloudId).toBe('legacy-c1');
    expect(origExp.data()?.categoryCloudId).toBe('cat-legacy');
    expect(origExp.data()?.receiptImagePath).toBe('/path/to/img.jpg');

    const newExp0 = await getDoc(doc(db, 'users', TEST_UID, 'expenses', 'new-0'));
    expect(newExp0.exists()).toBe(false);

    // Rollback run twice is safe and does not delete or duplicate data
    op = await getRestoreOperation(TEST_UID);
    expect(op?.phase).toBe('ROLLED_BACK');
  });

  it('replaces an expense edited after the backup was taken (stale backup updatedAt)', async () => {
    const db = enforcedFirestore();
    await setDoc(doc(db, 'users', TEST_UID, 'categories', 'cat-food'), {
      name: 'Food', iconName: 'food', colorInt: -1, transactionType: 'expense', sortOrder: 0, updatedAt: 1000,
    });
    // Edited "just now": its clock is newer than the backup copy of the same row.
    await setDoc(doc(db, 'users', TEST_UID, 'expenses', 'exp-0'), {
      amount: 99.0, dateMillis: 1700000000000, categoryId: 'cat-food', note: 'Edited after backup',
      transactionType: 'expense', updatedAt: Date.now(),
    });
    const backup = createTestBackup({ numExpenses: 1, prefix: 'exp' });
    backup.expenses[0].updatedAt = Date.now() - 86_400_000;

    const result = await executeReplace(backup, TEST_UID);
    expect(result.phase).toBe('COMPLETED');
    const exp0 = await getDoc(doc(db, 'users', TEST_UID, 'expenses', 'exp-0'));
    expect(exp0.data()?.note).toBe('Expense exp 0');
    expect(exp0.data()?.amount).toBe(10.5);
  });

  it('merge restore overwrites an expense edited after the backup was taken', async () => {
    const db = enforcedFirestore();
    await setDoc(doc(db, 'users', TEST_UID, 'categories', 'cat-food'), {
      name: 'Food', iconName: 'food', colorInt: -1, transactionType: 'expense', sortOrder: 0, updatedAt: 1000,
    });
    await setDoc(doc(db, 'users', TEST_UID, 'expenses', 'exp-0'), {
      amount: 99.0, dateMillis: 1700000000000, categoryId: 'cat-food', note: 'Edited after backup',
      transactionType: 'expense', updatedAt: Date.now(),
    });
    const backup = createTestBackup({ numExpenses: 1, prefix: 'exp' });
    backup.expenses[0].updatedAt = Date.now() - 86_400_000;

    await restoreBackup(backup, TEST_UID);
    const exp0 = await getDoc(doc(db, 'users', TEST_UID, 'expenses', 'exp-0'));
    expect(exp0.data()?.note).toBe('Expense exp 0');
  });

  it('a resume that fails before SNAPSHOT_READY keeps the original safety snapshot', async () => {
    const db = enforcedFirestore();
    await setDoc(doc(db, 'users', TEST_UID, 'categories', 'cat-food'), {
      name: 'Food', iconName: 'food', colorInt: -1, transactionType: 'expense', sortOrder: 0, updatedAt: 1000,
    });
    await setDoc(doc(db, 'users', TEST_UID, 'expenses', 'exp-original'), {
      amount: 42.0, dateMillis: 1700000000000, categoryId: 'cat-food', note: 'Only in the original account',
      transactionType: 'expense', updatedAt: 1000,
    });
    const backup = createTestBackup({ numExpenses: 2, prefix: 'new' });

    // First run gets as far as deleting exp-original, then fails.
    await expect(executeReplace(backup, TEST_UID, { failAfterExpenseDeleteBatch: 1 }))
      .rejects.toThrow('FAULT_INJECTED_AFTER_EXPENSE_DELETE_BATCH');
    let op = await getRestoreOperation(TEST_UID);
    expect(op?.phase).toBe('FAILED_RECOVERABLE');
    expect(op?.snapshotMeta).toBeDefined();

    // A resume dies before it re-reaches SNAPSHOT_READY...
    await expect(resumeReplace(op!, backup, TEST_UID, { failAfterSnapshot: true }))
      .rejects.toThrow('FAULT_INJECTED_AFTER_SNAPSHOT');
    op = await getRestoreOperation(TEST_UID);
    expect(op?.snapshotMeta).toBeDefined();

    // ...and the next resume must not re-snapshot the half-replaced account.
    await expect(resumeReplace(op!, backup, TEST_UID, { failBeforePreferences: true }))
      .rejects.toThrow('FAULT_INJECTED_BEFORE_PREFERENCES');
    op = await getRestoreOperation(TEST_UID);
    await rollbackReplace(op!, TEST_UID);

    const orig = await getDoc(doc(db, 'users', TEST_UID, 'expenses', 'exp-original'));
    expect(orig.exists()).toBe(true);
    expect(orig.data()?.note).toBe('Only in the original account');
  });

  it('refuses a safety snapshot whose recurring receipt chunk is missing', async () => {
    // Expense chunks already fail closed; a silently skipped receipt chunk would let
    // rollback replace the receipts collection with a partial list, and the deleted
    // receipts' occurrences would then be materialised a second time.
    // The receipt below is rules-shaped (id encodes template + date, expenseId is a
    // lowercase SHA-256 hex id) so this exercises the missing *chunk*, not row validation.
    const templateId = '11111111-2222-4333-8444-555555555555';
    await rulesEnv().withSecurityRulesDisabled(async (ctx) => {
      const adminDb = ctx.firestore();
      const base = { operationId: 'replace_test', ownerUid: TEST_UID, createdAt: 1000 };
      await adminDb.doc(`users/${TEST_UID}/restoreSnapshot/meta`).set({
        ...base, chunkCount: 1, receiptChunkCount: 2, totalExpenses: 0, totalCategories: 0, totalReceipts: 2,
        categories: [], recurringTemplates: [],
      });
      await adminDb.doc(`users/${TEST_UID}/restoreSnapshot/chunk_0`).set({ ...base, chunkIndex: 0, chunkCount: 1, expenses: [] });
      await adminDb.doc(`users/${TEST_UID}/restoreSnapshot/receipt_chunk_0`).set({
        ...base, chunkIndex: 0, chunkCount: 2,
        recurringReceipts: [{
          id: `${templateId}_2026-01-01`,
          templateId,
          scheduledDate: '2026-01-01',
          expenseId: 'a'.repeat(64),
          createdAt: 1,
        }],
      });
    });
    await expect(readSafetySnapshot(TEST_UID)).rejects.toThrow('SNAPSHOT_CHUNK_MISSING_OR_CHANGED');
  });

  it('13. account switch blocks continuation', async () => {
    const backup = createTestBackup({ numExpenses: 1 });
    await expect(executeReplace(backup, 'other-uid')).rejects.toThrow('AUTH_ACCOUNT_CHANGED');
  });

  it('15. >400 documents crosses a write-batch boundary', async () => {
    const db = enforcedFirestore();
    const backup = createTestBackup({ numExpenses: 450, prefix: 'bulk' });

    const result = await executeReplace(backup, TEST_UID);
    expect(result.success).toBe(true);

    const allExpenses = await getDocs(collection(db, 'users', TEST_UID, 'expenses'));
    expect(allExpenses.size).toBe(450);
  });

  it('16. existing merge restore semantics remain unchanged and non-destructive', async () => {
    const db = enforcedFirestore();

    // Pre-seed an unrelated expense
    await setDoc(doc(db, 'users', TEST_UID, 'categories', 'cat-food'), {
      name: 'Food',
      iconName: 'food',
      colorInt: -1,
      transactionType: 'expense',
      sortOrder: 0,
      updatedAt: 1000,
    });
    await setDoc(doc(db, 'users', TEST_UID, 'expenses', 'unrelated-exp'), {
      amount: 99.0,
      dateMillis: 1700000000000,
      categoryId: 'cat-food',
      note: 'Must stay in merge restore',
      transactionType: 'expense',
      updatedAt: 1000,
    });

    const backup = createTestBackup({ numExpenses: 1, prefix: 'merge-exp' });

    // Run ordinary merge restore
    const mergeResult = await restoreBackup(backup, TEST_UID);
    expect(mergeResult.success).toBe(true);

    // Verify unrelated expense was preserved by merge restore
    const unrelatedSnap = await getDoc(doc(db, 'users', TEST_UID, 'expenses', 'unrelated-exp'));
    expect(unrelatedSnap.exists()).toBe(true);

    // Verify merge expense was added
    const mergeSnap = await getDoc(doc(db, 'users', TEST_UID, 'expenses', 'merge-exp-0'));
    expect(mergeSnap.exists()).toBe(true);
  });

  it('preserves budgets for v1 merge/replace and restores exact v2 budget values after rollback', async () => {
    const { categoryBudgetRepository: repo } = await import('@/services/categoryBudgets');
    const initial=createTestBackup(); initial.schemaVersion=1; delete initial.categoryBudgets;
    await restoreBackup(initial,TEST_UID);
    const b={categoryId:'cat-food',monthlyLimit:400,warningThresholdPercent:80,updatedAt:Date.now()};
    await repo.save(TEST_UID,b,'cat-food',null);
    await restoreBackup(initial,TEST_UID);
    expect((await repo.getAll(TEST_UID))[0].monthlyLimit).toBe(400);
    await executeReplace(initial,TEST_UID);
    expect((await repo.getAll(TEST_UID))[0].monthlyLimit).toBe(400);
    const modern=createTestBackup();
    modern.categories.push({...modern.categories[0],id:'new-budget-cat',name:'New budget'});
    modern.categoryBudgets=[{...b,monthlyLimit:250,warningThresholdPercent:75},{...b,categoryId:'new-budget-cat',monthlyLimit:100}];
    await expect(executeReplace(modern,TEST_UID,{ failBeforePreferences: true })).rejects.toThrow('FAULT_INJECTED_BEFORE_PREFERENCES');
    expect((await repo.getAll(TEST_UID)).find(x=>x.categoryId==='cat-food')?.monthlyLimit).toBe(250);
    expect(await repo.getAll(TEST_UID)).toHaveLength(2);
    const op=await getRestoreOperation(TEST_UID);
    await rollbackReplace(op!,TEST_UID);
    expect((await repo.getAll(TEST_UID)).map(({updatedAt,...value})=>value)).toEqual([{categoryId:'cat-food',monthlyLimit:400,warningThresholdPercent:80}]);
    const empty=createTestBackup();
    await expect(executeReplace(empty,TEST_UID,{ failBeforePreferences: true })).rejects.toThrow('FAULT_INJECTED_BEFORE_PREFERENCES');
    expect(await repo.getAll(TEST_UID)).toEqual([]);
    const emptyOp=(await getRestoreOperation(TEST_UID))!;
    await expect(rollbackReplace({...emptyOp,operationId:'stale-operation'},TEST_UID)).rejects.toThrow('SNAPSHOT_OPERATION_MISMATCH');
    const {disableNetwork,enableNetwork}=await import('firebase/firestore');
    const db=enforcedFirestore();
    await disableNetwork(db);
    try { await expect(rollbackReplace(emptyOp,TEST_UID)).rejects.toThrow(); }
    finally { await enableNetwork(db); }
    expect((await getRestoreOperation(TEST_UID))?.phase).toBe('FAILED_RECOVERABLE');
    expect(await repo.getAll(TEST_UID)).toEqual([]);
    await rollbackReplace(emptyOp,TEST_UID);
    expect((await repo.getAll(TEST_UID))[0].monthlyLimit).toBe(400);
  });

  /**
   * AUD-006 in the journalled replace flow. The expense upsert batch carries the
   * restore-operation/lease update, so the revision reconciliation has to retry the pair:
   * expenses committed without their journal progress would be an unjournalled write path.
   */
  it('replaces over an expense whose stored revision is ahead of this device clock', async () => {
    const db = enforcedFirestore();
    await setDoc(doc(db, 'users', TEST_UID, 'categories', 'cat-food'), {
      name: 'Food', iconName: 'food', colorInt: -1, transactionType: 'expense', sortOrder: 0, updatedAt: 1000,
    });
    const ahead = Date.now() + 240_000;
    await setDoc(doc(db, 'users', TEST_UID, 'expenses', 'exp-0'), {
      amount: 99, dateMillis: 1700000000000, categoryId: 'cat-food', note: 'Fast clock row',
      transactionType: 'expense', updatedAt: ahead,
    });
    const backup = createTestBackup({ numExpenses: 1, prefix: 'exp' });

    const result = await executeReplace(backup, TEST_UID);
    expect(result.phase).toBe('COMPLETED');

    const row = (await getDoc(doc(db, 'users', TEST_UID, 'expenses', 'exp-0'))).data()!;
    expect(row.amount).toBe(10.5);
    expect(row.updatedAt).toBe(ahead + 1);
    // The journal advanced with the batch it was paired with: no in-flight step survives the
    // terminal write, and the lease/fencing pair the rules fence on is still there.
    const op = await getRestoreOperation(TEST_UID);
    expect(op?.phase).toBe('COMPLETED');
    expect(op?.progress?.step).toBeUndefined();
    expect(op?.progress?.fencingToken).toBeGreaterThan(0);
    expect(op?.progress?.leaseHolder).toBeTruthy();
  });

  /**
   * AUD-006 in rollback. The failed replace left the row on a future revision, so the rollback
   * batch — expenses plus journal progress — has to step over it too. Before the fix this threw
   * PERMISSION_DENIED and left the operation stuck in FAILED_RECOVERABLE.
   */
  it('rolls back over an expense whose stored revision is ahead of this device clock', async () => {
    const db = enforcedFirestore();
    await setDoc(doc(db, 'users', TEST_UID, 'categories', 'cat-food'), {
      name: 'Food', iconName: 'food', colorInt: -1, transactionType: 'expense', sortOrder: 0, updatedAt: 1000,
    });
    const ahead = Date.now() + 240_000;
    await setDoc(doc(db, 'users', TEST_UID, 'expenses', 'exp-0'), {
      amount: 42, dateMillis: 1700000000000, categoryId: 'cat-food', note: 'Original',
      transactionType: 'expense', updatedAt: ahead,
    });

    const backup = createTestBackup({ numExpenses: 1, prefix: 'exp' });
    backup.expenses[0].amount = 10.5;

    // The upsert commits (reconciled), then the injected failure leaves FAILED_RECOVERABLE.
    await expect(executeReplace(backup, TEST_UID, { failAfterExpenseUpsertBatch: 1 }))
      .rejects.toThrow('FAULT_INJECTED_AFTER_EXPENSE_UPSERT_BATCH');

    let op = await getRestoreOperation(TEST_UID);
    expect(op?.phase).toBe('FAILED_RECOVERABLE');
    expect(op?.snapshotMeta).toBeDefined();
    // The safety snapshot survives the failure: it is the only copy of the pre-replace rows.
    const snapshotBeforeRollback = await readSafetySnapshot(TEST_UID);
    expect(snapshotBeforeRollback.operationId).toBe(op!.operationId);
    expect(snapshotBeforeRollback.expenses[0].amount).toBe(42);
    const afterReplace = (await getDoc(doc(db, 'users', TEST_UID, 'expenses', 'exp-0'))).data()!;
    expect(afterReplace.amount).toBe(10.5);
    expect(afterReplace.updatedAt).toBeGreaterThan(ahead);

    // Rollback must step over that revision, keep its journal progress, and only drop the
    // snapshot once the restore is verified.
    await rollbackReplace(op!, TEST_UID);

    op = await getRestoreOperation(TEST_UID);
    expect(op?.phase).toBe('ROLLED_BACK');
    expect(op?.snapshotMeta).toBeDefined();
    const restored = (await getDoc(doc(db, 'users', TEST_UID, 'expenses', 'exp-0'))).data()!;
    expect(restored.amount).toBe(42);
    expect(restored.note).toBe('Original');
    await expect(readSafetySnapshot(TEST_UID)).rejects.toThrow('SNAPSHOT_NOT_FOUND');
  });


  /**
   * AUD-001. The replace path writes every backed-up category in one batch that also
   * carries the restore-journal lease renewal. A category whose type is not `expense`
   * spends a rules document-access call on `existsAfter(categoryBudgets/{id})`; the
   * journal update spends none. Before the fix this batch was chunked by row count only,
   * so a 25-income-category account failed at the first APPLYING batch — and the rollback
   * that follows writes categories the same way, so recovery failed too.
   */
  it('17. replace applies and rolls back more non-expense categories than one batch may read', async () => {
    const db = enforcedFirestore();
    const categories = Array.from({ length: 25 }, (_, i) => ({
      id: `inc-${i}`,
      name: `Income ${i}`,
      iconName: 'wallet',
      colorInt: 1,
      transactionType: 'income' as const,
      sortOrder: i,
      updatedAt: 1_700_000_000_000,
    }));

    // Pre-existing rows: every write is an UPDATE, which is the rule that costs an access.
    await rulesEnv().withSecurityRulesDisabled(async (ctx) => {
      const raw = ctx.firestore();
      for (const c of categories) {
        await setDoc(doc(raw, `users/${TEST_UID}/categories/${c.id}`), { ...c, updatedAt: 1000 });
      }
    });

    const backup = { ...createTestBackup({ numExpenses: 0 }), categories, expenses: [] };
    const result = await executeReplace(backup, TEST_UID);
    expect(result.success).toBe(true);

    const stored = await getDocs(collection(db, 'users', TEST_UID, 'categories'));
    expect(stored.size).toBe(25);
    expect(stored.docs.every((d) => d.data().transactionType === 'income')).toBe(true);

    const completed = await getRestoreOperation(TEST_UID);
    await expect(rollbackReplace(completed!, TEST_UID)).rejects.toThrow('RESTORE_OPERATION_CHANGED');
    // Rollback of an interrupted run uses the same batch access budget.
    await expect(executeReplace(backup, TEST_UID, { failBeforePreferences: true }))
      .rejects.toThrow('FAULT_INJECTED_BEFORE_PREFERENCES');
    const op = await getRestoreOperation(TEST_UID);
    await rollbackReplace(op!, TEST_UID);
    expect((await getDocs(collection(db, 'users', TEST_UID, 'categories'))).size).toBe(25);
  });

  /**
   * AUD-006. The snapshot is the only recovery path, and rollback writes it back as
   * authoritative state. A malformed row must therefore abort the rollback with a path-anchored
   * code *before* anything is written, and must leave both the journal (so the failure is
   * visible and retryable) and the snapshot documents (so the data is still there) intact —
   * never defaulted to 0, dropped, or read as "the account had no expenses".
   */
  it('18. a corrupt safety snapshot fails the rollback closed and preserves journal and snapshot', async () => {
    const db = enforcedFirestore();

    // Seed the account *before* the replace: the safety snapshot captures the pre-replace
    // state, so without a pre-existing row the snapshot would be empty and there would be
    // nothing to corrupt.
    await setDoc(doc(db, 'users', TEST_UID, 'categories', 'cat-food'), {
      name: 'Food',
      iconName: 'food',
      colorInt: -1,
      transactionType: 'expense',
      sortOrder: 0,
      updatedAt: 1000,
    });
    await setDoc(doc(db, 'users', TEST_UID, 'expenses', 'exp-original'), {
      amount: 42.0,
      dateMillis: 1700000000000,
      categoryId: 'cat-food',
      note: 'Crucial original expense',
      transactionType: 'expense',
      updatedAt: 1000,
    });

    const backup = createTestBackup({ numExpenses: 2, prefix: 'kept' });
    await executeReplace(backup, TEST_UID);
    const op = await getRestoreOperation(TEST_UID);
    expect(op?.phase).toBe('COMPLETED');

    // Corrupt the snapshot row the way a truncated or foreign-shape write would: the amount
    // becomes a string. The old reader defaulted this to 0.00 and rolled it back as the
    // account's real value.
    await rulesEnv().withSecurityRulesDisabled(async (ctx) => {
      const chunkRef = doc(ctx.firestore(), `users/${TEST_UID}/restoreSnapshot/chunk_0`);
      const chunk = (await getDoc(chunkRef)).data() as { expenses: Record<string, unknown>[] };
      expect(chunk.expenses).toHaveLength(1);
      await setDoc(chunkRef, { ...chunk, expenses: [{ ...chunk.expenses[0], amount: '12,50' }] });
    });

    // The reader refuses with the exact path, and the rollback surfaces it before writing.
    await expect(readSafetySnapshot(TEST_UID)).rejects.toThrow(/SNAPSHOT_INVALID: chunk_0\.expenses\[0\]\.amount/);
    await expect(rollbackReplace(op!, TEST_UID)).rejects.toThrow(/SNAPSHOT_INVALID: chunk_0\.expenses\[0\]\.amount/);

    // Fail-closed and side-effect free: the read happens before the journal is touched on both
    // clients, so the operation keeps its truthful COMPLETED state rather than claiming a
    // rollback ran. Nothing was written and nothing was deleted.
    const after = await getRestoreOperation(TEST_UID);
    expect(after?.phase).toBe('COMPLETED');

    // …and nothing was deleted from the snapshot, so the data is still recoverable.
    const snapshotMeta = await getDoc(doc(db, 'users', TEST_UID, 'restoreSnapshot', 'meta'));
    expect(snapshotMeta.exists()).toBe(true);
    expect((await getDoc(doc(db, 'users', TEST_UID, 'restoreSnapshot', 'chunk_0'))).exists()).toBe(true);

    // The corrupt payload was never written back: the account still holds exactly the two
    // replaced rows at their real amounts, and no row was defaulted to 0.00.
    const expensesAfter = await getDocs(collection(db, 'users', TEST_UID, 'expenses'));
    expect(expensesAfter.docs.map((d) => d.data().amount).sort((a, b) => a - b)).toEqual([10.5, 11.5]);
    expect(expensesAfter.docs.every((d) => typeof d.data().amount === 'number')).toBe(true);
  });

  it('v2 merge upserts represented budgets and preserves omitted budgets', async () => {
    const { categoryBudgetRepository: repo } = await import('@/services/categoryBudgets');
    const base=createTestBackup();
    base.categories.push({...base.categories[0],id:'other-budget-cat',name:'Other'});
    await restoreBackup(base,TEST_UID);
    const b={categoryId:'other-budget-cat',monthlyLimit:300,warningThresholdPercent:90,updatedAt:Date.now()};
    await repo.save(TEST_UID,b,b.categoryId,null);
    base.categoryBudgets=[{...b,categoryId:'cat-food',monthlyLimit:250}];
    await restoreBackup(base,TEST_UID);
    expect((await repo.getAll(TEST_UID)).map(({updatedAt,...value})=>value)).toEqual([
      {categoryId:'cat-food',monthlyLimit:250,warningThresholdPercent:90},
      {categoryId:'other-budget-cat',monthlyLimit:300,warningThresholdPercent:90},
    ]);
  });

});
