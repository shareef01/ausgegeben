import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { doc, setDoc } from 'firebase/firestore';
import type { Expense } from '@/models/types';
import {
  enforcedFirestore,
  resetEnforcedHarness,
  startEnforcedHarness,
  stopEnforcedHarness,
  TEST_UID,
} from './enforcedHarness';
import {
  allTimeHistoryStore,
  clearAllTimeHistory,
  createMemoryHistoryPersistence,
  resetHistorySessionsForTests,
  setHistoryPersistenceForTests,
} from '@/services/allTimeHistoryStore';
import { expenseRepository } from '@/repositories/expenseRepository';
import { executeReplace } from '@/services/backupReplace';
import { BACKUP_FORMAT_IDENTIFIER } from '@/services/backupFormat';

vi.mock('@/services/firebase', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/firebase')>();
  return { ...actual, getFirebaseFirestore: () => enforcedFirestore() };
});

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for allTimeHistoryStore condition');
}

describe('PE-11 bounded resumable All-Time history store (enforced emulator)', () => {
  beforeAll(async () => {
    await startEnforcedHarness();
  });

  afterAll(async () => {
    await stopEnforcedHarness();
  });

  beforeEach(async () => {
    await resetEnforcedHarness();
    resetHistorySessionsForTests();
    setHistoryPersistenceForTests(createMemoryHistoryPersistence());
    const db = enforcedFirestore();
    await setDoc(doc(db, 'users', TEST_UID, 'categories', 'cat-1'), {
      id: 'cat-1', name: 'Food', iconName: 'restaurant', colorInt: -1,
      transactionType: 'expense', sortOrder: 0, updatedAt: 1000,
    });
  });

  afterEach(async () => {
    await clearAllTimeHistory(TEST_UID);
    setHistoryPersistenceForTests();
  });

  it('resumes interrupted backfill from persisted cursor and serves warm period toggles with zero reads', async () => {
    const db = enforcedFirestore();
    const baseTime = 1_700_000_000_000;
    for (let i = 0; i < 7; i++) {
      await setDoc(doc(db, 'users', TEST_UID, 'expenses', `exp-${i}`), {
        id: `exp-${i}`,
        amount: 10 + i,
        dateMillis: baseTime + i * 1000,
        categoryId: 'cat-1',
        note: `Row ${i}`,
        transactionType: 'expense',
        updatedAt: baseTime + i * 1000,
      });
    }

    // 1. Interrupt after the first 3-row page commits.
    let firstPassReads = 0;
    let firstPassError = false;
    let firstPassCount = 0;
    const unsub1 = allTimeHistoryStore.subscribe(
      TEST_UID,
      (items, error) => {
        firstPassCount = items.length;
        firstPassError = error;
      },
      {
        pageSize: 3,
        beforeBackfillPage(afterId, pageIndex) {
          if (pageIndex === 1) throw new Error('QUOTA_WINDOW_INTERRUPTED');
          void afterId;
        },
        onBackfillPage(count) { firstPassReads += count; },
      },
    );
    await waitForCondition(() => firstPassError && firstPassCount === 3);
    unsub1();
    expect(firstPassReads).toBe(3);

    // 2. Simulate full app reload (drop in-memory session, keep persistence) and resume.
    resetHistorySessionsForTests();
    let resumedReads = 0;
    let latest: Expense[] = [];
    let latestIncomplete = true;
    const unsub2 = allTimeHistoryStore.subscribe(
      TEST_UID,
      (items, _error, incomplete) => {
        latest = items;
        latestIncomplete = incomplete;
      },
      {
        pageSize: 3,
        onBackfillPage(count) { resumedReads += count; },
      },
    );
    await waitForCondition(() => !latestIncomplete && latest.length === 7);
    unsub2();
    // Only the remaining 4 rows were fetched (page 0's 3 rows were never re-read).
    expect(resumedReads).toBe(4);
    expect(latest.map(e => e.id)).toEqual(['exp-6', 'exp-5', 'exp-4', 'exp-3', 'exp-2', 'exp-1', 'exp-0']);

    // 3. Toggle away and back to All Time: 0 Firestore backfill reads.
    let toggleReads = 0;
    let toggleItems: Expense[] = [];
    const unsub3 = allTimeHistoryStore.subscribe(
      TEST_UID,
      items => { toggleItems = items; },
      {
        pageSize: 3,
        onBackfillPage(count) { toggleReads += count; },
      },
    );
    expect(toggleReads).toBe(0);
    expect(toggleItems).toHaveLength(7);
    unsub3();

    // 4. Insights All Time reuses the hydrated corpus without truncation.
    const insights = await expenseRepository.getAllExpensesCapped(5_000);
    expect(insights.truncated).toBe(false);
    expect(insights.items).toHaveLength(7);
  });

  it('tracks live creates, edits, soft-deletes, Replace invalidation, and sign-out wipe', async () => {
    const db = enforcedFirestore();
    const now = Date.now() - 5_000;
    await setDoc(doc(db, 'users', TEST_UID, 'expenses', 'seed-1'), {
      id: 'seed-1', amount: 20, dateMillis: now, categoryId: 'cat-1',
      note: 'Initial', transactionType: 'expense', updatedAt: now,
    });

    let latest: Expense[] = [];
    let latestIncomplete = true;
    const unsub = allTimeHistoryStore.subscribe(TEST_UID, (items, _error, incomplete) => {
      latest = items;
      latestIncomplete = incomplete;
    });
    await waitForCondition(() => !latestIncomplete && latest.length === 1);

    // Live create + edit
    const createdId = await expenseRepository.insertExpense({
      amount: 35, dateMillis: now + 1000, categoryId: 'cat-1',
      note: 'Created live', transactionType: 'expense',
    });
    await waitForCondition(() => latest.some(e => e.id === createdId && e.note === 'Created live'));

    await expenseRepository.updateExpense({
      id: createdId, amount: 40, dateMillis: now + 1000, categoryId: 'cat-1',
      note: 'Edited live', transactionType: 'expense',
    });
    await waitForCondition(() => latest.some(e => e.id === createdId && e.note === 'Edited live' && e.amount === 40));

    // Soft-delete (does not bump updatedAt — observed via deleted == true listener)
    await expenseRepository.deleteExpense(createdId);
    await waitForCondition(() => !latest.some(e => e.id === createdId));

    // Replace recovery invalidates the local corpus and rescans the replaced ledger
    const backup = {
      format: BACKUP_FORMAT_IDENTIFIER,
      schemaVersion: 1 as const,
      appVersion: '2.4.1',
      exportedAt: new Date().toISOString(),
      preferences: { currency: 'EUR' as const, monthlyBudget: null },
      categories: [{ id: 'cat-1', name: 'Food', iconName: 'restaurant', colorInt: -1, transactionType: 'expense' as const, sortOrder: 0 }],
      expenses: [
        { id: 'replaced-a', amount: 5, dateMillis: now + 2000, categoryId: 'cat-1', note: 'Replaced A', transactionType: 'expense' as const, updatedAt: now },
        { id: 'replaced-b', amount: 6, dateMillis: now + 3000, categoryId: 'cat-1', note: 'Replaced B', transactionType: 'expense' as const, updatedAt: now },
      ],
    };
    await executeReplace(backup, TEST_UID);
    await waitForCondition(() =>
      !latestIncomplete &&
      latest.length === 2 &&
      latest.map(e => e.id).join(',') === 'replaced-b,replaced-a',
    );
    unsub();

    // Sign-out cleanup wipes both in-memory and persisted history
    expect(await clearAllTimeHistory(TEST_UID)).toBe(true);
    expect(allTimeHistoryStore.getCompleteCorpus(TEST_UID)).toBeNull();
  });
});
