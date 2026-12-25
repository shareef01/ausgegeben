import { chromium, expect, test } from '@playwright/test';

test('a later account cleanup cannot hide an interrupted account cleanup across restarts', async ({ baseURL }, testInfo) => {
  const profile = testInfo.outputPath('profile');
  const launch = () => chromium.launchPersistentContext(profile, { baseURL });
  async function openFixture(context: Awaited<ReturnType<typeof launch>>) {
    const page = await context.newPage();
    await page.route('**/cleanup-fixture', route =>
      route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Local cleanup fixture</title>' }),
    );
    await page.goto('/cleanup-fixture');
    return page;
  }
  const first = await launch();
  try {
    const page = await openFixture(first);
    await page.evaluate(async () => {
      const cleanupPath = '/src/services/localCleanup.ts';
      const journalPath = '/src/services/expenseSubmissionJournal.ts';
      const { runLocalCleanup, hasPendingLocalCleanup } = await import(cleanupPath);
      const { beginExpenseSubmission } = await import(journalPath);
      await beginExpenseSubmission('synthetic-account-a');

      // Interruption after a confirmed cloud deletion, before the app-local journal can clear.
      Object.defineProperty(indexedDB, 'databases', {
        configurable: true,
        value: () => new Promise(() => {}),
      });
      void runLocalCleanup({ uid: 'synthetic-account-a', mode: 'delete-account' });
      if (!hasPendingLocalCleanup()) throw new Error('Expected the cleanup to be persisted');
    });
  } finally {
    await first.close();
  }

  const second = await launch();
  try {
    const page = await openFixture(second);
    expect(await page.evaluate(async () => {
      const cleanupPath = '/src/services/localCleanup.ts';
      const { runLocalCleanup, hasPendingLocalCleanup } = await import(cleanupPath);
      if (!hasPendingLocalCleanup()) throw new Error('Expected the interrupted request after browser restart');
      await runLocalCleanup({ uid: 'synthetic-account-b', mode: 'sign-out' });
      return hasPendingLocalCleanup();
    })).toBe(true);
  } finally {
    await second.close();
  }

  const third = await launch();
  try {
    const page = await third.newPage();
    await page.goto('/');
    await expect(page.locator('#auth-email')).toBeVisible();
    expect(await page.evaluate(async () => {
      const cleanupPath = '/src/services/localCleanup.ts';
      const { hasPendingLocalCleanup } = await import(cleanupPath);
      const rows = await new Promise<{ uid: string }[]>((resolve, reject) => {
        const open = indexedDB.open('ausgegeben-operations');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const all = db.transaction('pendingExpenseSubmissions').objectStore('pendingExpenseSubmissions').getAll();
          all.onsuccess = () => resolve(all.result);
          all.onerror = () => reject(all.error);
        };
      });
      return { pending: hasPendingLocalCleanup(), orphaned: rows.some(row => row.uid === 'synthetic-account-a') };
    })).toEqual({ pending: false, orphaned: false });
  } finally {
    await third.close();
  }
});
