import { expect, type Page } from '@playwright/test';
import { en } from '../src/i18n/en';

/** Matches `.env.emulator` and `firebase.json`'s `emulators` block. */
export const PROJECT_ID = 'demo-ausgegeben';
const API_KEY = 'fake-api-key';
/** Hosts exported by `firebase emulators:exec`; defaults match firebase.json. */
export const AUTH_EMULATOR = `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST ?? '127.0.0.1:9099'}`;
export const FIRESTORE_EMULATOR = `http://${process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080'}`;

/** Create a user directly against the Auth emulator's REST API, pre-verified so the
 * app's write paths (gated on `emailVerified`) work without an email round-trip. */
export async function createVerifiedUser(email: string, password: string): Promise<string> {
  const signUpRes = await fetch(
    `${AUTH_EMULATOR}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=${API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    },
  );
  const signUpJson = await signUpRes.json();
  if (!signUpRes.ok) {
    throw new Error(`createVerifiedUser: signUp failed: ${JSON.stringify(signUpJson)}`);
  }
  const updateRes = await fetch(
    `${AUTH_EMULATOR}/identitytoolkit.googleapis.com/v1/accounts:update?key=${API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer owner' },
      body: JSON.stringify({ localId: signUpJson.localId, emailVerified: true }),
    },
  );
  if (!updateRes.ok) {
    throw new Error(`createVerifiedUser: emailVerified update failed: ${await updateRes.text()}`);
  }
  return signUpJson.localId;
}

/** Wipe every emulator account between tests so email addresses can be reused. */
export async function resetAuthEmulator(): Promise<void> {
  await fetch(`${AUTH_EMULATOR}/emulator/v1/projects/${PROJECT_ID}/accounts`, { method: 'DELETE' });
}

/** Wipe every emulator Firestore document between tests. */
export async function resetFirestoreEmulator(): Promise<void> {
  await fetch(
    `${FIRESTORE_EMULATOR}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`,
    { method: 'DELETE' },
  );
}

/** Sign in through the real UI form and wait for the authenticated shell to render. */
export async function signIn(
  page: Page,
  email: string,
  password: string,
  rememberMe = false,
  path = '/',
): Promise<void> {
  await page.goto(path);
  await page.locator('#auth-email').fill(email);
  await page.locator('#auth-password').fill(password);
  // The checkbox itself is visually hidden (a custom checkbox is rendered inside the
  // label); clicking the label is what a real user does and avoids the hidden input
  // intercepting-pointer-events failure `.check()` hits directly on it.
  if (rememberMe) await page.locator('label[for="auth-remember-me"]').click();
  await page.locator('form button[type="submit"]').click();

  // A brand-new account sees the onboarding flow once, after auth but before the app
  // shell — skip it so tests can assume `#app-main` is the sign-in completion signal.
  const appMain = page.locator('#app-main');
  const onboardingSkip = page.getByRole('button', { name: en.onboardingSkip });
  await Promise.race([
    appMain.waitFor({ state: 'attached', timeout: 15_000 }),
    onboardingSkip.waitFor({ state: 'visible', timeout: 15_000 }),
  ]);
  if (await onboardingSkip.isVisible().catch(() => false)) {
    await onboardingSkip.click();
    await appMain.waitFor({ state: 'attached', timeout: 15_000 });
  }
}

/** Whether a Firestore SDK IndexedDB database is currently open in this page's origin. */
export async function firestoreIndexedDbExists(page: Page): Promise<boolean> {
  return page.evaluate(async () => {
    if (!('databases' in indexedDB)) return false;
    const dbs = await indexedDB.databases();
    return dbs.some((db) => (db.name ?? '').toLowerCase().includes('firestore'));
  });
}

export async function readLocalStorage(page: Page, key: string): Promise<string | null> {
  return page.evaluate((k) => window.localStorage.getItem(k), key);
}

/** Reload from the page and wait for the next document, including during route updates. */
export async function reloadPage(page: Page): Promise<void> {
  await Promise.all([
    page.waitForEvent('domcontentloaded'),
    page.evaluate(() => { setTimeout(() => location.reload(), 0); }),
  ]);
}

/** Request a CSS breakpoint width even when a classic scrollbar consumes part of it. */
export async function setLayoutViewport(page: Page, width: number, height: number, minimum: number): Promise<void> {
  const media = `(min-width: ${minimum}px)`;
  await page.setViewportSize({ width, height });
  const gutter = await page.evaluate((query) => (
    matchMedia(query).matches ? 0 : innerWidth - document.documentElement.clientWidth
  ), media);
  if (gutter > 0) await page.setViewportSize({ width: width + gutter, height });
  await expect.poll(() => page.evaluate((query) => matchMedia(query).matches, media)).toBe(true);
}

export const TRUSTED_DEVICE_KEY = 'ausgegeben-trusted-device-persistence';

/** Seed an already authorized profile using all fields of the previous grant format. */
export function seedScopedTrust(page: Page, uid: string): Promise<void> {
  return page.addInitScript(owner => {
    if (sessionStorage.getItem('test-trust-seeded')) return;
    localStorage.setItem('ausgegeben-history-storage-consent', 'synthetic-grant');
    localStorage.setItem('ausgegeben-trusted-device-owner', owner);
    localStorage.setItem('ausgegeben-trusted-device-persistence', 'true');
    sessionStorage.setItem('test-trust-seeded', 'true');
  }, uid).then(() => undefined);
}
