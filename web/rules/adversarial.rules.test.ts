import { assertFails, assertSucceeds, initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { deleteDoc, deleteField, doc, setDoc, updateDoc, writeBatch } from 'firebase/firestore';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// 2026-10-18 audit: adversarial cases a raw Firebase client (public API key, own
// account) could try, plus the concurrency behaviour the clients rely on.
const UID = 'alice';
const TEMPLATE = '11111111-2222-4333-8444-555555555555';
const HEX64 = 'a'.repeat(64);

let testEnv: RulesTestEnvironment;

beforeAll(async () => {
  const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8088').split(':');
  testEnv = await initializeTestEnvironment({
    projectId: 'demo-ausgegeben-rules',
    firestore: { rules: readFileSync(resolve(process.cwd(), '../firestore.rules'), 'utf8'), host, port: Number(port) },
  });
}, 30_000);

afterAll(async () => {
  await testEnv?.cleanup();
});

const owner = () => testEnv.authenticatedContext(UID, { email_verified: true }).firestore();
const receipt = (overrides: Record<string, unknown> = {}) => ({
  templateId: TEMPLATE, scheduledDate: '2026-01-31', expenseId: HEX64, createdAt: 1_700_000_000_000, ...overrides,
});
const receiptPath = (date = '2026-01-31') => `users/${UID}/recurringOccurrences/${TEMPLATE}_${date}`;

beforeEach(async () => {
  await testEnv.clearFirestore();
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, `users/${UID}/categories/food`), {
      name: 'Food', iconName: 'x', colorInt: 1, transactionType: 'expense', sortOrder: 0, updatedAt: 1000,
    });
    await setDoc(doc(db, `users/${UID}/categories/pay`), {
      name: 'Pay', iconName: 'x', colorInt: 1, transactionType: 'income', sortOrder: 1, updatedAt: 1000,
    });
  });
});

describe('recurring occurrence receipts are immutable replay guards', () => {
  it('accepts a well-formed receipt and refuses rewriting it', async () => {
    await assertSucceeds(setDoc(doc(owner(), receiptPath()), receipt()));
    await assertFails(setDoc(doc(owner(), receiptPath()), receipt({ expenseId: 'b'.repeat(64) })));
    await assertFails(updateDoc(doc(owner(), receiptPath()), { createdAt: 1_700_000_000_001 }));
  });

  it('refuses a receipt whose document id does not encode its template and date', async () => {
    await assertFails(setDoc(doc(owner(), receiptPath('2026-02-01')), receipt()));
  });

  it('refuses a non-hash expense id, an invalid date, or a far-future createdAt', async () => {
    await assertFails(setDoc(doc(owner(), receiptPath()), receipt({ expenseId: 'not-a-hash' })));
    await assertFails(setDoc(doc(owner(), `users/${UID}/recurringOccurrences/${TEMPLATE}_2026-02-30`), receipt({ scheduledDate: '2026-02-30' })));
    await assertFails(setDoc(doc(owner(), receiptPath()), receipt({ createdAt: Date.now() + 3_600_000 })));
  });

  it('refuses deleting a receipt outside account deletion', async () => {
    await assertSucceeds(setDoc(doc(owner(), receiptPath()), receipt()));
    const db = owner();
    const batch = writeBatch(db);
    batch.delete(doc(db, receiptPath()));
    await assertFails(batch.commit());
  });
});

describe('cross-document constraints a raw client might bypass', () => {
  it('refuses a category budget on an income category', async () => {
    await assertFails(setDoc(doc(owner(), `users/${UID}/categoryBudgets/pay`), {
      monthlyLimit: 100, warningThresholdPercent: 80, updatedAt: Date.now(),
    }));
    await assertSucceeds(setDoc(doc(owner(), `users/${UID}/categoryBudgets/food`), {
      monthlyLimit: 100, warningThresholdPercent: 80, updatedAt: Date.now(),
    }));
  });

  it('refuses a lowercase or unlisted currency, matching backup validation', async () => {
    const prefs = {
      currency: 'EUR', locale: 'en', themeMode: 'system', dailyReminder: true,
      reminderHour: 19, reminderMinute: 0, analyticsPeriod: 'this_month', updatedAt: Date.now(),
    };
    await assertFails(setDoc(doc(owner(), `users/${UID}/settings/preferences`), { ...prefs, currency: 'eur' }));
    await assertFails(setDoc(doc(owner(), `users/${UID}/settings/preferences`), { ...prefs, currency: 'JPY' }));
    await assertSucceeds(setDoc(doc(owner(), `users/${UID}/settings/preferences`), prefs));
  });
});

describe('concurrent expense edits (documented limitation, not a guarantee)', () => {
  it('accepts two writes with an equal updatedAt: the later commit wins whole', async () => {
    const path = `users/${UID}/expenses/e1`;
    const base = { amount: 10, dateMillis: Date.UTC(2026, 0, 1), categoryId: 'food', note: '', transactionType: 'expense' };
    const stamp = Date.now();
    await assertSucceeds(setDoc(doc(owner(), path), { ...base, updatedAt: stamp }));
    // Device A and device B both edit with the same clock reading. The rules order
    // revisions with >=, so neither is refused; there is no field-level merge.
    await assertSucceeds(setDoc(doc(owner(), path), { ...base, note: 'device A', updatedAt: stamp }));
    await assertSucceeds(setDoc(doc(owner(), path), { ...base, amount: 12, updatedAt: stamp }));
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const { getDoc } = await import('firebase/firestore');
      const snap = await getDoc(doc(ctx.firestore(), path));
      expect(snap.data()).toMatchObject({ amount: 12, note: '' });
    });
  });

  it('refuses an older revision arriving late (a delayed offline write)', async () => {
    const path = `users/${UID}/expenses/e2`;
    const base = { amount: 10, dateMillis: Date.UTC(2026, 0, 1), categoryId: 'food', note: '', transactionType: 'expense' };
    const stamp = Date.now();
    await assertSucceeds(setDoc(doc(owner(), path), { ...base, updatedAt: stamp }));
    await assertFails(setDoc(doc(owner(), path), { ...base, amount: 99, updatedAt: stamp - 60_000 }));
  });

  it('refuses stripping updatedAt via deleteField or setDoc to bypass revision monotonicity (AUS-A03)', async () => {
    const path = `users/${UID}/expenses/e3`;
    const base = { amount: 10, dateMillis: Date.UTC(2026, 0, 1), categoryId: 'food', note: '', transactionType: 'expense' };
    const stamp = Date.now();
    await assertSucceeds(setDoc(doc(owner(), path), { ...base, updatedAt: stamp }));
    await assertFails(updateDoc(doc(owner(), path), { amount: 1, updatedAt: deleteField() }));
    await assertFails(setDoc(doc(owner(), path), { ...base, amount: 1 }));
    // Partial updates that do not touch updatedAt preserve the merged timestamp and succeed.
    await assertSucceeds(updateDoc(doc(owner(), path), { note: 'partial ok' }));
  });

  it('enforces monotonic updatedAt on categories too (AUS-A03)', async () => {
    const path = `users/${UID}/categories/food`;
    const stamp = Date.now();
    await assertSucceeds(updateDoc(doc(owner(), path), { name: 'Food v2', updatedAt: stamp }));
    await assertFails(updateDoc(doc(owner(), path), { name: 'Stale Food', updatedAt: stamp - 5_000 }));
    await assertFails(updateDoc(doc(owner(), path), { name: 'Stripped Food', updatedAt: deleteField() }));
  });
});

describe('restore concurrency fencing at the Firestore boundary (AUS-A01, N-02, N-05)', () => {
  const opPath = `users/${UID}/meta/restoreOperation`;
  const seedActiveOp = async (phase: string, overrides: Record<string, unknown> = {}) => {
    const now = Date.now();
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), opPath), {
        operationId: 'op-active',
        ownerUid: UID,
        mode: 'replace',
        backupFingerprint: 'fp-1',
        phase,
        createdAt: now - 5_000,
        updatedAt: now - 1_000,
        progress: {
          leaseHolder: 'holder-A',
          leaseExpiresAt: now + 60_000,
          fencingToken: 2,
          step: 'expenses_upsert',
        },
        ...overrides,
      });
    });
    return now;
  };

  it('blocks ordinary financial mutations while an active APPLYING lease is held', async () => {
    const now = await seedActiveOp('APPLYING');
    const db = owner();
    await assertFails(setDoc(doc(db, `users/${UID}/expenses/concurrent-1`), {
      amount: 15, dateMillis: Date.UTC(2026, 0, 2), categoryId: 'food', note: 'race', transactionType: 'expense', updatedAt: now,
    }));
    await assertFails(updateDoc(doc(db, `users/${UID}/categories/food`), { name: 'Raced', updatedAt: now }));
    await assertFails(setDoc(doc(db, `users/${UID}/categoryBudgets/food`), {
      monthlyLimit: 100, warningThresholdPercent: 80, updatedAt: now,
    }));
    await assertFails(setDoc(doc(db, receiptPath()), receipt({ createdAt: now })));
    // Deleting the active restoreOperation or its snapshot from a stale tab is also refused.
    await assertFails(deleteDoc(doc(db, opPath)));
  });

  it('allows fenced restore batches that atomically advance meta/restoreOperation', async () => {
    const now = await seedActiveOp('APPLYING');
    const db = owner();
    const batch = writeBatch(db);
    batch.set(doc(db, `users/${UID}/expenses/restored-1`), {
      amount: 25, dateMillis: Date.UTC(2026, 0, 2), categoryId: 'food', note: 'from restore', transactionType: 'expense', updatedAt: now,
    });
    batch.update(doc(db, opPath), {
      updatedAt: now,
      'progress.leaseHolder': 'holder-A',
      'progress.fencingToken': 2,
      'progress.leaseExpiresAt': now + 60_000,
    });
    await assertSucceeds(batch.commit());
  });

  it('allows deleting recurring occurrence receipts only inside a fenced ROLLING_BACK batch (N-02)', async () => {
    const db = owner();
    await assertSucceeds(setDoc(doc(db, receiptPath()), receipt()));
    const now = await seedActiveOp('ROLLING_BACK');
    // Unfenced delete still fails.
    await assertFails(deleteDoc(doc(db, receiptPath())));
    // Fenced rollback batch succeeds.
    const batch = writeBatch(db);
    batch.delete(doc(db, receiptPath()));
    batch.update(doc(db, opPath), {
      updatedAt: now,
      'progress.leaseHolder': 'holder-A',
      'progress.fencingToken': 2,
      'progress.leaseExpiresAt': now + 60_000,
    });
    await assertSucceeds(batch.commit());
  });

  // FIN-001: a Replace goes back to the backup's receipts, so later charges are due again.
  const deleteReceiptWithJournal = (now: number, journal: Record<string, unknown> = {}) => {
    const db = owner();
    const batch = writeBatch(db);
    batch.delete(doc(db, receiptPath()));
    batch.update(doc(db, opPath), {
      updatedAt: now,
      'progress.leaseHolder': 'holder-A',
      'progress.fencingToken': 2,
      'progress.leaseExpiresAt': now + 60_000,
      ...journal,
    });
    return batch.commit();
  };

  it('allows the live writer of a Replace to delete receipts together with its journal', async () => {
    await assertSucceeds(setDoc(doc(owner(), receiptPath()), receipt()));
    const now = await seedActiveOp('APPLYING');
    await assertFails(deleteDoc(doc(owner(), receiptPath())));
    await assertSucceeds(deleteReceiptWithJournal(now));
  });

  it.each([
    ['before the snapshot is sealed', 'PREPARING', {}],
    ['before writing starts', 'SNAPSHOT_READY', {}],
    ['while verifying', 'VERIFYING', {}],
    ['after a failure', 'FAILED_RECOVERABLE', {}],
    ['after completion', 'COMPLETED', {}],
    ['after a rollback', 'ROLLED_BACK', {}],
    ['with an expired lease', 'APPLYING', { progress: { leaseHolder: 'holder-A', leaseExpiresAt: 1, fencingToken: 2 } }],
  ])('refuses deleting receipts %s', async (_when, phase, overrides) => {
    await assertSucceeds(setDoc(doc(owner(), receiptPath()), receipt()));
    const now = await seedActiveOp(phase, overrides);
    await assertFails(deleteReceiptWithJournal(now));
  });

  it('refuses deleting receipts for a writer whose Replace was taken over, or another account', async () => {
    await assertSucceeds(setDoc(doc(owner(), receiptPath()), receipt()));
    const now = await seedActiveOp('APPLYING');
    await assertFails(deleteReceiptWithJournal(now, { 'progress.leaseHolder': 'holder-B' }));
    await assertFails(deleteReceiptWithJournal(now, { 'progress.fencingToken': 1 }));
    const mallory = testEnv.authenticatedContext('mallory', { email_verified: true }).firestore();
    await assertFails(deleteDoc(doc(mallory, receiptPath())));
  });

  it('rejects creating restoreOperation directly in APPLYING or with unbounded progress maps (N-05)', async () => {
    const now = Date.now();
    const db = owner();
    await assertFails(setDoc(doc(db, opPath), {
      operationId: 'op-bad', ownerUid: UID, mode: 'replace', backupFingerprint: 'fp',
      phase: 'APPLYING', createdAt: now, updatedAt: now,
    }));
    await assertFails(setDoc(doc(db, opPath), {
      operationId: 'op-bad2', ownerUid: UID, mode: 'replace', backupFingerprint: 'fp',
      phase: 'PREPARING', createdAt: now, updatedAt: now,
      progress: { evilKey: 'x'.repeat(500) },
    }));
  });
});

describe('category migration vs deletion isolation (AUS-A05)', () => {
  it('blocks setting deletionState=deleting or deleting a category while migrationState=migrating', async () => {
    const db = owner();
    const catRef = doc(db, `users/${UID}/categories/food`);
    await assertSucceeds(updateDoc(catRef, {
      migrationState: 'migrating',
      pendingTransactionType: 'income',
      updatedAt: Date.now(),
    }));
    await assertFails(updateDoc(catRef, { deletionState: 'deleting', updatedAt: Date.now() + 1 }));
    await assertFails(deleteDoc(catRef));
  });
});

describe('snapshot bounds and account deletion skew (AUS-A02, AUS-A04)', () => {
  it('rejects snapshot chunks exceeding 300 expenses (AUS-A02)', async () => {
    const now = Date.now();
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `users/${UID}/meta/restoreOperation`), {
        operationId: 'op-snap', ownerUid: UID, mode: 'replace', backupFingerprint: 'fp',
        phase: 'PREPARING', createdAt: now, updatedAt: now,
      });
    });
    const oversized = Array.from({ length: 301 }, (_, i) => ({ id: `e${i}` }));
    await assertFails(setDoc(doc(owner(), `users/${UID}/restoreSnapshot/chunk_0`), {
      operationId: 'op-snap', ownerUid: UID, createdAt: now, chunkIndex: 0, expenses: oversized,
    }));
  });

  it('enforces the tight +60s future skew bound on account deletion marker (GO-3 / AUS-A04)', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const db = testEnv.authenticatedContext(UID, { email_verified: true, auth_time: nowSec }).firestore();
    await assertFails(setDoc(doc(db, `users/${UID}/meta/accountDeletion`), {
      pendingDeletion: true,
      state: 'deleting',
      startedAt: Date.now() + 120_000,
    }));
    await assertSucceeds(setDoc(doc(db, `users/${UID}/meta/accountDeletion`), {
      pendingDeletion: true,
      state: 'deleting',
      startedAt: Date.now() + 30_000,
    }));
  });
});

describe('clearing a deleted transaction (PRIV-001)', () => {
  const path = `users/${UID}/expenses/lunch`;
  const row = { amount: 12.5, dateMillis: 1_700_000_000_000, categoryId: 'food', note: 'private', transactionType: 'expense', updatedAt: 1000 };
  const fence = { generation: '', revision: 1000 };
  const clear = { amount: 0.01, note: '', dateMillis: 946684800000 };
  const stored = (data: object) => testEnv.withSecurityRulesDisabled(async (ctx) => setDoc(doc(ctx.firestore(), path), data));

  it('removes the content of a deleted row, once or twice', async () => {
    await stored({ ...row, deleted: true, deleteFence: fence, idempotencyKey: 'k', cloudId: 'c' });
    const patch = { ...clear, deleteFence: deleteField(), idempotencyKey: deleteField(), cloudId: deleteField() };
    await assertSucceeds(updateDoc(doc(owner(), path), patch));
    await assertSucceeds(updateDoc(doc(owner(), path), patch));
  });

  it('refuses clearing a live row, a partial clearing, and changes hidden in one', async () => {
    await stored(row);
    await assertFails(updateDoc(doc(owner(), path), { ...clear, deleted: true }));
    await stored({ ...row, deleted: true, deleteFence: fence });
    await assertFails(updateDoc(doc(owner(), path), clear));
    for (const extra of [{ note: 'other' }, { updatedAt: 1 }, { sneaky: 1 }]) {
      await assertFails(updateDoc(doc(owner(), path), { ...clear, deleteFence: deleteField(), ...extra }));
    }
    const mallory = testEnv.authenticatedContext('mallory', { email_verified: true }).firestore();
    await assertFails(updateDoc(doc(mallory, path), { ...clear, deleteFence: deleteField() }));
  });

  it('refuses writing content into a row that stays deleted', async () => {
    await stored({ ...row, ...clear, deleted: true });
    for (const content of [{ note: 'back' }, { amount: 5 }, { dateMillis: 1_700_000_000_000 }]) {
      await assertFails(updateDoc(doc(owner(), path), { ...content, updatedAt: Date.now() }));
    }
  });
});
