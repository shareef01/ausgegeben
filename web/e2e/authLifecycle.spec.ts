import { expect, test } from '@playwright/test';
import { en } from '../src/i18n/en';
import {
  createVerifiedUser,
  firestoreIndexedDbExists,
  readLocalStorage,
  reloadPage,
  resetAuthEmulator,
  resetFirestoreEmulator,
  signIn,
  TRUSTED_DEVICE_KEY,
} from './helpers';

const PASSWORD = 'correct horse battery staple';

test.beforeEach(async () => {
  await resetAuthEmulator();
  await resetFirestoreEmulator();
});

/** Opens the Settings tab from the authenticated app shell. */
async function openSettings(page: import('@playwright/test').Page) {
  await page.getByRole('button', { name: en.navSettings }).click();
  await expect(page.getByRole('checkbox', { name: en.settingsTrustedDevice })).toBeVisible();
}

async function signOut(page: import('@playwright/test').Page) {
  await page.getByRole('button', { name: en.settingsSignOut, exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: en.settingsSignOut }).click();
  await page.locator('#auth-email').waitFor({ state: 'attached', timeout: 15_000 });
}

async function enableTrustedDevice(page: import('@playwright/test').Page) {
  await Promise.all([
    page.waitForEvent('framenavigated', (frame) => frame === page.mainFrame()),
    page.getByRole('checkbox', { name: en.settingsTrustedDevice }).click(),
  ]);
  await expect(page.locator('#app-main')).toBeVisible({ timeout: 15_000 });
}

test.describe('session-only auth persistence', () => {
  test('signing out of a memory-only session does not report retained Firestore storage', async ({ page }) => {
    const email = `memory-only-${test.info().workerIndex}@example.com`;
    await createVerifiedUser(email, PASSWORD);
    await signIn(page, email, PASSWORD, /* rememberMe */ true);
    expect(await firestoreIndexedDbExists(page)).toBe(false);

    await openSettings(page);
    await signOut(page);
    await expect(page.locator('#auth-email')).toBeVisible();
    await expect.poll(() => page.evaluate(() =>
      Object.keys(localStorage).filter((key) => key.startsWith('ausgegeben-local-cleanup-pending')).length,
    )).toBe(0);
    expect(await readLocalStorage(page, 'ausgegeben-firestore-storage-retained')).toBeNull();
    await expect(page.getByText(en.settingsFirestoreStorageRetained)).toHaveCount(0);
  });

  test('a plain reload keeps a session-only sign-in, but a fresh browser context does not', async ({ page, context }) => {
    const email = `session-${test.info().workerIndex}@example.com`;
    await createVerifiedUser(email, PASSWORD);
    await signIn(page, email, PASSWORD, /* rememberMe */ false);

    await page.reload();
    await expect(page.locator('#app-main')).toBeVisible({ timeout: 15_000 });

    // A brand new context has no sessionStorage carried over — this is what a real
    // browser restart looks like for session-only persistence.
    const freshContext = await context.browser()!.newContext();
    const freshPage = await freshContext.newPage();
    await freshPage.goto('/');
    await expect(freshPage.locator('#auth-email')).toBeVisible({ timeout: 15_000 });
    await freshContext.close();
  });

  test('an explicit "remember me" sign-in survives a fresh browser context', async ({ page, context }) => {
    const email = `remember-${test.info().workerIndex}@example.com`;
    await createVerifiedUser(email, PASSWORD);
    await signIn(page, email, PASSWORD, /* rememberMe */ true);

    const storageState = await context.storageState({ indexedDB: true });
    const freshContext = await context.browser()!.newContext({ storageState });
    const freshPage = await freshContext.newPage();
    await freshPage.goto('/');
    await expect(freshPage.locator('#app-main')).toBeVisible({ timeout: 15_000 });
    await freshContext.close();
  });
});

// AUTH-1: a device-wide "trusted device" flag silently opted the *next* account on a
// shared browser into durable, on-disk Firestore caching, and survived sign-out.
test.describe('AUTH-1: trusted-device persistence does not leak across accounts', () => {
  test('full lifecycle: opt-in, sign-out reset, and the next account starting memory-only', async ({ page, context }) => {
    const userA = `trusted-a-${test.info().workerIndex}@example.com`;
    const userB = `trusted-b-${test.info().workerIndex}@example.com`;
    await createVerifiedUser(userA, PASSWORD);
    await createVerifiedUser(userB, PASSWORD);

    // 1-2: User A signs in and enables persistent storage.
    await signIn(page, userA, PASSWORD);
    await openSettings(page);
    await enableTrustedDevice(page);

    // 3: IndexedDB now holds a persistent Firestore cache for User A.
    expect(JSON.parse((await readLocalStorage(page, TRUSTED_DEVICE_KEY))!).owner).toBeTruthy();
    expect(await firestoreIndexedDbExists(page)).toBe(true);

    // 4: User A signs out.
    await openSettings(page);
    await signOut(page);

    // Disk storage is retained when the SDK cannot prove all queues are empty.
    expect(await firestoreIndexedDbExists(page)).toBe(true);
    await expect(page.getByText(en.settingsFirestoreStorageRetained)).toBeVisible();
    expect(await readLocalStorage(page, TRUSTED_DEVICE_KEY)).toBeNull();

    // 7: User B signs in without ever touching the toggle.
    await signIn(page, userB, PASSWORD);

    expect(await readLocalStorage(page, TRUSTED_DEVICE_KEY)).toBeNull();
    await openSettings(page);
    await expect(page.getByRole('checkbox', { name: en.settingsTrustedDevice })).not.toBeChecked();
    expect(await page.evaluate(async () => {
      const modulePath = '/src/services/firebase.ts';
      return (await import(modulePath)).isFirestoreCachePersistent();
    })).toBe(false);

    const storageState = await context.storageState({ indexedDB: true });
    const freshContext = await context.browser()!.newContext({ storageState });
    const freshPage = await freshContext.newPage();
    await freshPage.goto('/');
    await expect(freshPage.getByText(en.settingsFirestoreStorageRetained)).toBeVisible();
    expect(await firestoreIndexedDbExists(freshPage)).toBe(true);
    await freshContext.close();
  });

  test('an explicit opt-in by the second account still works', async ({ page }) => {
    const userB = `trusted-optin-${test.info().workerIndex}@example.com`;
    await createVerifiedUser(userB, PASSWORD);
    await signIn(page, userB, PASSWORD);

    await openSettings(page);
    await enableTrustedDevice(page);

    expect(JSON.parse((await readLocalStorage(page, TRUSTED_DEVICE_KEY))!).owner).toBeTruthy();
    expect(await firestoreIndexedDbExists(page)).toBe(true);
  });
});

// AUTH-2: session-only persistence has no built-in cross-tab signal, so a tab that did
// not itself sign out kept rendering as authenticated indefinitely.
// AUTH-3: the invalidation in the receiving tab must also remove that tab's own
// Firebase Auth session — under session-only persistence the initiating tab cannot
// reach the receiving tab's sessionStorage copy, so a merely-visual invalidation would
// resurrect the user on the next reload of that tab.
test.describe('AUTH-2/AUTH-3: cross-tab logout propagation', () => {
  test('signing out in one tab invalidates another open tab sharing the same session, and survives a reload', async ({ context }) => {
    const email = `crosstab-${test.info().workerIndex}@example.com`;
    await createVerifiedUser(email, PASSWORD);

    const tabA = await context.newPage();
    await signIn(tabA, email, PASSWORD, /* rememberMe */ false);

    // sessionStorage is per top-level browsing context and is NOT shared by a page
    // independently opened in the same BrowserContext (e.g. context.newPage()) — only
    // by a genuine child window (window.open()/target="_blank" from the signed-in page
    // itself). That is the realistic precondition here: a duplicated tab, or a link
    // opened in a new tab from the already-signed-in one.
    const [tabB] = await Promise.all([
      context.waitForEvent('page'),
      tabA.evaluate(() => window.open(window.location.href, '_blank')),
    ]);
    await expect(tabB.locator('#app-main')).toBeVisible({ timeout: 15_000 });

    await openSettings(tabA);
    await signOut(tabA);

    // Tab B never triggered sign-out itself, and is never reloaded here — it must react
    // to the broadcast on its own within a bounded time.
    await expect(tabB.locator('#auth-email')).toBeVisible({ timeout: 5_000 });
    await expect(tabB.locator('#app-main')).toHaveCount(0);

    // The store-level invalidation is synchronous, but tab B's local Firebase signOut
    // (which removes this tab's persisted session copy) is not — wait for the storage
    // to be actually cleared before reloading, or the reload would race the cleanup
    // and the test would be flaky rather than green/red on the real behavior.
    await expect.poll(() =>
      tabB.evaluate(() => {
        for (let i = 0; i < sessionStorage.length; i++) {
          const key = sessionStorage.key(i);
          if (key?.startsWith('firebase:authUser')) return true;
        }
        return false;
      }),
      { timeout: 5_000 },
    ).toBe(false);

    // AUTH-3: the invalidation must not be merely visual/in-memory. Before the fix,
    // this reload let onAuthStateChanged restore the user from tab B's own
    // sessionStorage copy and land back in the authenticated app.
    await tabB.reload();
    await expect(tabB.locator('#auth-email')).toBeVisible({ timeout: 15_000 });
    await expect(tabB.locator('#app-main')).toHaveCount(0);
  });
});

/**
 * Onboarding-preference race: the gate used to render onboarding whenever
 * `onboardingComplete` was false, including while the preference snapshot was still
 * loading or had reported a cache-only "no document". A returning account could
 * therefore land back in onboarding on a plain reload. The value is now tri-state
 * (completed / not completed / not known yet) and completion is one-way.
 */
test.describe('onboarding persistence', () => {
  test('a reload never re-enters onboarding for an account that completed it', async ({ page }) => {
    const email = `onboarded-${test.info().workerIndex}@example.com`;
    await createVerifiedUser(email, PASSWORD);
    await signIn(page, email, PASSWORD);
    await expect(page.locator('#app-main')).toBeVisible({ timeout: 15_000 });

    await reloadPage(page);
    await expect(page.locator('#app-main')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('button', { name: en.onboardingSkip })).toHaveCount(0);
    await expect(page.getByText(en.onboardingPage1Title, { exact: true })).toHaveCount(0);
  });
});

test('explicit sign-out removes unsubmitted drafts in both tabs', async ({ context, page }) => {
  const email = 'draft-privacy@example.com';
  await createVerifiedUser(email, PASSWORD);
  await signIn(page, email, PASSWORD);
  const peer = await context.newPage();
  await signIn(peer, email, PASSWORD);

  const draftCount = (tab: typeof page) => tab.evaluate(() =>
    Object.keys(sessionStorage).filter(key => key.startsWith('ausgegeben-txn-draft:')).length,
  );
  for (const [tab, amount] of [[page, '14.50'], [peer, '17.50']] as const) {
    await tab.locator('.fab-add:visible').click();
    await tab.getByRole('dialog', { name: en.addTransaction })
      .getByRole('textbox', { name: en.addAmountLabel }).fill(amount);
    await expect.poll(() => draftCount(tab)).toBe(1);
    await tab.reload();
    await expect(tab.locator('#app-main')).toBeVisible();
  }

  await openSettings(page);
  await signOut(page);
  await expect(peer.locator('#auth-email')).toBeVisible();
  await expect.poll(() => Promise.all([draftCount(page), draftCount(peer)])).toEqual([0, 0]);
});
