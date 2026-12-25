import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseEnv, validateProductionEnv, validateReleaseAssets } from './prod-env.mjs';

const complete = Object.fromEntries([
  'VITE_FIREBASE_API_KEY', 'VITE_FIREBASE_AUTH_DOMAIN', 'VITE_FIREBASE_PROJECT_ID',
  'VITE_FIREBASE_APP_ID', 'VITE_FIREBASE_APP_CHECK_KEY',
].map((key) => [key, `valid-${key}`]));

test('complete production config passes without requiring optional diagnostics', () => {
  assert.deepEqual(validateProductionEnv(complete), []);
});

test('missing and placeholder values fail closed', () => {
  const invalid = { ...complete, VITE_FIREBASE_API_KEY: '', VITE_FIREBASE_APP_ID: 'YOUR_APP_ID' };
  assert.deepEqual(validateProductionEnv(invalid), ['VITE_FIREBASE_API_KEY', 'VITE_FIREBASE_APP_ID']);
});

test('dotenv parser handles comments and quoted values', () => {
  assert.deepEqual(parseEnv('# comment\nA="one"\nB=two\n'), { A: 'one', B: 'two' });
});

test('release assets permit the shell fallback and reject private cache routes and debug output', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ausgegeben-build-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dist = path.join(root, 'dist');
  fs.mkdirSync(path.join(dist, 'assets'), { recursive: true });
  const worker = path.join(dist, 'sw.js');
  const app = path.join(dist, 'assets', 'app-demo.js');
  const shell = 'w.precacheAndRoute([{url:"index.html"},{url:"assets/app-demo.js"}]);' +
    'w.registerRoute(new w.NavigationRoute(w.createHandlerBoundToURL("index.html")));';
  fs.writeFileSync(worker, shell);
  fs.writeFileSync(app, 'console.log("app");');
  assert.deepEqual(validateReleaseAssets(root), []);

  fs.writeFileSync(worker, shell + 'w.registerRoute("/account", privateCache);');
  fs.writeFileSync(app, 'o.resetHistorySessionsForTests();');
  fs.writeFileSync(app + '.map', '{}');
  assert.deepEqual(validateReleaseAssets(root), [
    'source map emitted',
    'test or emulator marker in assets/app-demo.js',
    'service worker routes differ from the static shell allowlist',
  ]);
});
