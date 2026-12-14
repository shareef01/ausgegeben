/**
 * Builds two PWA releases and exercises a cross-tab update in Chromium.
 * Firebase is disabled. A build-only fixture mounts the real update banner and
 * holds the same guards the app uses for drafts and queued Firestore writes.
 *
 * Run from web/: node qa/pwa-update-repro.mjs
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { chromium } from 'playwright';
import { build } from 'vite';

const work = await mkdtemp(join(tmpdir(), 'aus-pwa-'));
const envKeys = [
  'VITE_FIREBASE_API_KEY', 'VITE_FIREBASE_AUTH_DOMAIN', 'VITE_FIREBASE_PROJECT_ID',
  'VITE_FIREBASE_APP_ID', 'VITE_FIREBASE_APP_CHECK_KEY', 'VITE_ERROR_REPORT_URL',
];
for (const key of envKeys) process.env[key] = '';

let version = 'A';
let browser;
const screenshots = process.env.PWA_AUDIT_SHOTS_DIR;
if (screenshots) await mkdir(screenshots, { recursive: true });
const types = {
  '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2', '.ico': 'image/x-icon',
};
const server = createServer(async (req, res) => {
  const root = resolve(work, version);
  const url = new URL(req.url, 'http://localhost');
  const file = resolve(root, '.' + url.pathname);
  const target = file === root ? join(root, 'index.html') : file;
  try {
    if (!target.startsWith(root + sep)) throw new Error('Unexpected request path');
    const body = await readFile(target);
    res.writeHead(200, {
      'Content-Type': types[extname(target)] ?? 'application/octet-stream',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(body);
  } catch {
    res.writeHead(404).end();
  }
});

try {
  for (const release of ['A', 'B']) {
    await build({
      mode: 'pwa-audit',
      logLevel: 'error',
      build: { outDir: join(work, release) },
      plugins: [{
        name: 'pwa-audit-fixture',
        enforce: 'pre',
        transform(code, id) {
          if (id.endsWith('/src/views/InsightsView.tsx')) {
            return `${code}\nexport const pwaAuditRelease = ${JSON.stringify(release)};`;
          }
          if (!id.endsWith('/src/main.tsx')) return;
          return `
            import { PwaUpdateBanner } from '@/components/PwaUpdateBanner';
            import { beginCriticalOperation, preloadChunks } from '@/services/staleBuild';
            import { trackQueuedWrite } from '@/services/queuedWrites';
            const loadInsights = () => import('@/views/InsightsView');
            window.pwaAudit = {
              release: ${JSON.stringify(release)},
              holds: {},
              hold(name) { window.pwaAudit.holds[name] = beginCriticalOperation(); },
              releaseHold(name) { window.pwaAudit.holds[name](); },
              warmLazyRoute: () => preloadChunks([loadInsights]),
              readLazyRoute: async () => (await loadInsights()).pwaAuditRelease,
              holdWrite() {
                trackQueuedWrite(new Promise((resolve) => { window.pwaAudit.acknowledgeWrite = resolve; }));
              },
            };
            ${code.replace('<App />', '<PwaUpdateBanner />')}
          `;
        },
      }],
    });
  }

  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${server.address().port}/`;
  browser = await chromium.launch(process.env.PW_CHROMIUM
    ? { executablePath: process.env.PW_CHROMIUM } : {});
  const context = await browser.newContext();
  const editingTab = await context.newPage();
  const updatingTab = await context.newPage();

  // Install A, then open both tabs under its worker.
  await editingTab.goto(origin);
  await editingTab.waitForFunction(async () => Boolean(await navigator.serviceWorker.getRegistration()), null, { timeout: 15_000 });
  await editingTab.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await editingTab.reload();
  await updatingTab.goto(origin);
  for (const page of [editingTab, updatingTab]) {
    await page.waitForFunction(() => navigator.serviceWorker.controller && window.pwaAudit?.release === 'A');
  }

  await editingTab.evaluate(async () => {
    await window.pwaAudit.warmLazyRoute();
    for (const purpose of ['draft', 'restore', 'rollback', 'account deletion']) {
      window.pwaAudit.hold(purpose);
    }
    window.pwaAudit.holdWrite();
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      window.pwaAudit.newController = true;
    });
  });
  version = 'B';
  await editingTab.evaluate(async () => (await navigator.serviceWorker.ready).update().then(() => undefined));
  const button = (page) => page.getByRole('button', { name: 'reload', exact: true });
  await button(editingTab).waitFor();
  await button(updatingTab).waitFor();
  if (screenshots) await editingTab.locator('.pwa-update-banner').screenshot({ path: join(screenshots, 'update-available.png') });
  await button(editingTab).click();
  assert.equal(await editingTab.evaluate(() => window.pwaAudit.release), 'A');

  // Accept in the other tab. The controller changes in both tabs, but the
  // editing tab must hold its current document until both guards clear.
  await button(updatingTab).click();
  await updatingTab.waitForFunction(() => window.pwaAudit?.release === 'B');
  await editingTab.waitForFunction(() => window.pwaAudit?.newController || window.pwaAudit?.release === 'B');
  assert.equal(await editingTab.evaluate(() => window.pwaAudit.release), 'A', 'The update reloaded the editing tab');
  await editingTab.getByText('update ready. finish any open draft', { exact: false }).waitFor();
  if (screenshots) await editingTab.locator('.pwa-update-banner').screenshot({ path: join(screenshots, 'update-waiting-for-work.png') });
  await context.setOffline(true);
  assert.equal(await editingTab.evaluate(() => window.pwaAudit.readLazyRoute()), 'A',
    'A deferred shell must still use its preloaded release A route after worker B activates');
  await context.setOffline(false);
  for (const purpose of ['draft', 'restore', 'rollback']) {
    await editingTab.evaluate(name => window.pwaAudit.releaseHold(name), purpose);
    assert.equal(await editingTab.evaluate(() => window.pwaAudit.release), 'A',
      'An in-flight critical operation still holds the app shell');
  }
  await editingTab.evaluate(() => window.pwaAudit.releaseHold('account deletion'));
  assert.equal(await editingTab.evaluate(() => window.pwaAudit.release), 'A', 'The write is still pending');
  await editingTab.evaluate(() => window.pwaAudit.acknowledgeWrite());
  await editingTab.waitForFunction(() => window.pwaAudit?.release === 'B');
  assert.equal(await editingTab.evaluate(() => window.pwaAudit.readLazyRoute()), 'B');
  console.log('Both tabs updated after pending work cleared. The offline deferred shell loaded its own lazy route.');

  await context.setOffline(true);
  await editingTab.goto(`${origin}?audit=offline`);
  await editingTab.waitForFunction(() => window.pwaAudit?.release === 'B');
  console.log('The new app shell opens offline after the update.');
} finally {
  await browser?.close();
  server.close();
  await rm(work, { recursive: true, force: true });
}
