import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

// A browser can ask for a script the server does not have: it holds an older build, or a
// deploy is still spreading. Whatever it gets then must not be kept, or the app stays
// blank until a forced reload. smoke.mjs checks the same on the live site.
const { hosting } = JSON.parse(fs.readFileSync(new URL('../../firebase.json', import.meta.url), 'utf8'));

test('a missing build file is not answered with the app page', () => {
  assert.deepEqual(hosting.rewrites, [{ source: '!/assets/**', destination: '/index.html' }]);
});

test('scripts and styles are revalidated, because a 404 gets the same header', () => {
  const rules = hosting.headers.filter(({ source }) => source.startsWith('/assets/') && /\b(js|css)\b/.test(source));
  assert.equal(rules.length, 1);
  // Not no-cache: Hosting then never answers 304 and sends every file again on each load.
  assert.deepEqual(rules[0].headers, [{ key: 'Cache-Control', value: 'public, max-age=0, must-revalidate' }]);
});
