import { expect, test } from '@playwright/test';
import { createVerifiedUser, FIRESTORE_EMULATOR, PROJECT_ID, signIn } from './helpers';

test('resumes an interrupted All Time scan on reconnect without replaying the checkpoint', async ({ page }) => {
  const email = `history-reconnect-${Date.now()}@example.test`;
  const password = 'Synthetic-history-42';
  const uid = await createVerifiedUser(email, password);
  const ids = Array.from({ length: 41 }, (_, index) => `row-${String(index).padStart(3, '0')}`);
  const root = `projects/${PROJECT_ID}/databases/(default)/documents/users/${uid}/expenses`;
  const seed = await fetch(`${FIRESTORE_EMULATOR}/v1/projects/${PROJECT_ID}/databases/(default)/documents:commit`, {
    method: 'POST',
    headers: { authorization: 'Bearer owner', 'content-type': 'application/json' },
    body: JSON.stringify({ writes: ids.map(id => ({ update: { name: `${root}/${id}`, fields: {
      amount: { doubleValue: 1.01 }, dateMillis: { integerValue: '1700000000000' },
      note: { stringValue: 'Synthetic reconnect test' },
      categoryId: { stringValue: '0' }, transactionType: { stringValue: 'expense' },
    } } })) }),
  });
  expect(seed.ok, await seed.text()).toBe(true);
  await signIn(page, email, password);
  await page.waitForFunction(async () => {
    const path = '/src/services/firebase.ts';
    const { getFirebaseFirestore } = await import(path);
    return getFirebaseFirestore() !== null;
  });
  await page.evaluate(async () => {
    const firebasePath = '/src/services/firebase.ts';
    const historyPath = '/src/services/allTimeHistoryStore.ts';
    const { getFirebaseAuth, getFirebaseFirestore } = await import(firebasePath);
    const { allTimeHistoryStore } = await import(historyPath);
    const sdkUrl = performance.getEntriesByType('resource').map(e => e.name)
      .find(url => url.includes('/firebase_firestore.js'))!;
    const { disableNetwork, enableNetwork } = await import(sdkUrl);
    const db = getFirebaseFirestore();
    const cursors: (string | null)[] = [];
    let interrupted = false;
    Object.assign(window, {
      reconnectCursors: cursors,
      reconnectHistory: async () => {
        await enableNetwork(db);
        window.dispatchEvent(new Event('online'));
      },
    });
    allTimeHistoryStore.subscribe(getFirebaseAuth().currentUser.uid, (rows: { id: string }[], _error: boolean,
      _incomplete: boolean, status: { error: boolean; verified: boolean }) => {
      Object.assign(window, { reconnectState: { ...status, ids: rows.map(row => row.id).sort() } });
    }, {
      pageSize: 20,
      beforeBackfillPage: async (cursor: string | null, index: number) => {
        cursors.push(cursor);
        if (!interrupted && index === 1) {
          interrupted = true;
          await disableNetwork(db);
        }
      },
    });
  });
  const state = () => page.evaluate(() => Reflect.get(window, 'reconnectState'));
  await expect.poll(state).toMatchObject({ error: true, verified: false, ids: ids.slice(0, 20) });
  await page.evaluate(() => Reflect.get(window, 'reconnectHistory')());
  await expect.poll(state).toMatchObject({ error: false, verified: true, ids });
  expect(await page.evaluate(() => Reflect.get(window, 'reconnectCursors')))
    .toEqual([null, 'row-019', 'row-019', 'row-039']);
});
