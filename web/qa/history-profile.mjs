// Run from web: node qa/history-profile.mjs
// Optimized application build and rendered views, with a loopback-only synthetic repository.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright';
import { build, preview } from 'vite';

const outDir = await mkdtemp(join(tmpdir(), 'aus-history-'));
const sizes = process.env.HISTORY_PROFILE_ROWS?.split(',').map(Number) ?? [100, 1_000, 10_000, 30_000, 50_000];
const samples = Number(process.env.HISTORY_PROFILE_SAMPLES ?? 3);
const screenshots = process.env.HISTORY_SCREENSHOTS_DIR;
const isWebKit = process.env.HISTORY_PROFILE_BROWSER === 'webkit';
if (screenshots) await mkdir(screenshots, { recursive: true });
for (const name of ['API_KEY', 'PROJECT_ID', 'APP_ID', 'AUTH_DOMAIN', 'APP_CHECK_KEY']) {
  process.env['VITE_FIREBASE_' + name] = '';
}
process.env.VITE_ERROR_REPORT_URL = '';

let browser;
let server;
try {
  await build({
    mode: 'production',
    logLevel: 'error',
    build: { outDir },
    plugins: [{
      name: 'synthetic-history-profile',
      enforce: 'pre',
      transform(code, id) {
        if (!id.endsWith('/src/main.tsx')) return;
        return code.replace("import { App } from './App';",
          "import { HistoryProfileApp as App } from '../qa/history-profile.tsx';");
      },
    }],
  });
  server = await preview({
    logLevel: 'error', build: { outDir },
    preview: { host: '127.0.0.1', port: 0 },
  });
  const url = `http://127.0.0.1:${server.httpServer.address().port}`;
  const executablePath = isWebKit ? process.env.PW_WEBKIT : process.env.PW_CHROMIUM;
  browser = await (isWebKit ? webkit : chromium).launch(executablePath ? { executablePath } : {});
  for (const n of sizes) {
    for (let sample = 1; sample <= samples; sample++) {
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 }, locale: 'en-US', serviceWorkers: 'block',
      });
      // Keep builds disconnected from external services.
      await context.route('**/*', route =>
        route.request().url().startsWith(url + '/') ? route.continue() : route.abort());
      const page = await context.newPage();
      page.on('pageerror', error => console.error(error.message));
      page.on('console', message => {
        if (message.type() === 'error') console.error(message.text());
      });
      page.setDefaultTimeout(10_000);
      const session = isWebKit ? null : await context.newCDPSession(page);
      await session?.send('Performance.enable');
      if (session && process.env.HISTORY_PROFILE_SLOW_NETWORK === '1') {
        await session.send('Network.enable');
        await session.send('Network.emulateNetworkConditions', {
          offline: false, latency: 150, downloadThroughput: 500_000, uploadThroughput: 200_000,
        });
      }
      const heap = async () => {
        if (!session) return null;
        await session.send('HeapProfiler.collectGarbage');
        const { metrics } = await session.send('Performance.getMetrics');
        return Math.round(metrics.find(item => item.name === 'JSHeapUsedSize').value / 1024);
      };
      await page.addInitScript(() => {
        window.profilePerf = { lcp: null, shifts: [], events: [], blocking: 0 };
        const observe = (type, collect, options = {}) => {
          if (!PerformanceObserver.supportedEntryTypes.includes(type)) return;
          new PerformanceObserver(list => {
            for (const entry of list.getEntries()) collect(entry);
          }).observe({ type, buffered: true, ...options });
        };
        const label = node => node?.classList?.[0] ?? node?.nodeName;
        observe('largest-contentful-paint', e => {
          window.profilePerf.lcp = { ms: e.startTime, element: label(e.element) };
        });
        observe('layout-shift', e => {
          if (!e.hadRecentInput) window.profilePerf.shifts.push({
            ms: e.startTime, value: e.value, sources: e.sources.map(source => label(source.node)),
          });
        });
        observe('event', e => {
          if (e.interactionId) window.profilePerf.events.push({
            event: e.name, duration: e.duration, target: label(e.target),
          });
        }, { durationThreshold: 16 });
        observe('longtask', e => { window.profilePerf.blocking += Math.max(0, e.duration - 50); });
      });
      const ms = (start) => Math.round(performance.now() - start);
      const firstRow = page.locator('.transaction-row').first();
      let start = performance.now();
      await page.goto(`${url}/?rows=${n}`);
      await firstRow.waitFor().catch(async error => {
        console.error(await page.locator('body').innerText());
        throw error;
      });
      const coldStartupMs = ms(start);
      start = performance.now();
      await page.reload();
      await firstRow.waitFor();
      const warmStartupMs = ms(start);
      const monthBudget = page.locator('.budget-bar__spent');
      const currentMonthRowCount = Math.ceil(n / 24);
      const expectedMonthTotal = Array.from({ length: currentMonthRowCount }, (_, index) => 1 + (index * 24) % 100)
        .reduce((sum, amount) => sum + amount, 0);
      const euroAmount = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'EUR' });
      const budgetBeforeFilter = await monthBudget.innerText();
      assert(budgetBeforeFilter.includes(euroAmount.format(expectedMonthTotal)));
      const search = page.getByRole('searchbox');
      const filtersSubscriptions = await page.evaluate(() => window.historyFixtureStats.expenseSubscriptions);
      await search.fill('no matching transaction');
      await firstRow.waitFor({ state: 'hidden' });
      assert.equal(await monthBudget.innerText(), budgetBeforeFilter, 'Record filters changed the monthly budget');
      assert.equal(await page.evaluate(() => window.historyFixtureStats.expenseSubscriptions),
        filtersSubscriptions, 'Record filters started a second monthly subscription');
      await search.fill('');
      await firstRow.waitFor();
      const heapMonthKiB = await heap();
      const period = (name) => page.getByRole('option', { name, exact: true }).click();
      const pickPeriod = async (name) => {
        await page.locator('.record-filters .period-select__trigger').click();
        await period(name);
      };
      start = performance.now();
      await pickPeriod('all time');
      const footer = page.locator('.record-list-more');
      await footer.getByText(new RegExp(`\\b${n}\\b`)).waitFor();
      const allTimeMs = ms(start);
      const mountedRows = await page.locator('.transaction-row').count();
      const summary = page.locator('.finance-summary-card');
      const expected = euroAmount.format(Math.floor(n / 100) * 5_050);
      assert((await summary.innerText()).includes(expected), 'Record summary must total the entire input');
      start = performance.now();
      await search.fill('History profile oldest search match');
      await page.getByText('History profile oldest search match', { exact: true }).waitFor();
      assert.equal(await page.locator('.transaction-row').count(), 1);
      const searchMs = ms(start);
      assert((await summary.innerText()).includes(expected), 'Presentation filter changed the financial total');
      start = performance.now();
      await search.fill('');
      await page.getByLabel('sort by', { exact: true }).selectOption('amount_desc');
      await footer.waitFor();
      const sortMs = ms(start);
      const heapAllTimeKiB = await heap();
      const repeatMs = [];
      for (let i = 0; i < 5; i++) {
        start = performance.now();
        await pickPeriod('this month');
        await firstRow.waitFor();
        await pickPeriod('all time');
        await footer.getByText(new RegExp(`\\b${n}\\b`)).waitFor();
        repeatMs.push(ms(start));
      }
      const heapAfterRepeatsKiB = await heap();
      start = performance.now();
      await page.getByRole('button', { name: 'insights', exact: true }).click();
      await page.locator('.insights-period-card').waitFor();
      await page.locator('.insights-period-card .period-picker').click();
      await page.getByRole('dialog').getByRole('button', { name: 'all time', exact: true }).click();
      await page.locator('.cashflow-chart').first().waitFor();
      const chartMs = ms(start);
      if (n > 5_000) await page.locator('.data-truncated-notice').waitFor();
      if (screenshots) await page.screenshot({ path: join(screenshots, `insights-${n}-${sample}.png`) });
      let entry;
      if (process.env.HISTORY_PROFILE_ENTRY === '1') {
        start = performance.now();
        await page.getByRole('button', { name: 'add transaction', exact: true }).click();
        const dialog = page.getByRole('dialog').filter({ has: page.getByLabel('amount', { exact: true }) });
        await dialog.getByLabel('amount', { exact: true }).fill('12.50');
        await dialog.getByRole('button', { name: 'save', exact: true }).click();
        await dialog.waitFor({ state: 'hidden' });
        assert.equal(await page.evaluate(() => window.historyFixtureStats.saved), 1);
        entry = { actions: 3, totalMs: ms(start) };
      }
      console.log(JSON.stringify({
        n, sample, coldStartupMs, warmStartupMs, allTimeMs, searchMs, sortMs, chartMs, repeatMs,
        heapMonthKiB, heapAllTimeKiB, heapAfterRepeatsKiB, mountedRows, entry,
        ...await page.evaluate(() => ({ fixture: window.historyFixtureStats, perf: window.profilePerf })),
      }));
      await context.close();
    }
  }
} finally {
  await browser?.close();
  server?.httpServer.close();
  await rm(outDir, { recursive: true, force: true });
}
