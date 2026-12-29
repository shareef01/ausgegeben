import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { firstDifference } from './check-live-rules.mjs';

const script = fileURLToPath(new URL('./check-live-rules.mjs', import.meta.url));
const repositoryRules = fs.readFileSync(new URL('../../firestore.rules', import.meta.url), 'utf8');
const { default: project } = JSON.parse(fs.readFileSync(new URL('../../.firebaserc', import.meta.url), 'utf8')).projects;

test('line endings do not count, any other change does', () => {
  assert.equal(firstDifference('a\nb\n', 'a\r\nb'), null);
  assert.deepEqual(firstDifference('a\nb\n', 'a\nc\n'), { line: 2, expected: 'b', live: 'c' });
  assert.deepEqual(firstDifference('a\nb\n', 'a\n'), { line: 2, expected: 'b', live: '(end of file)' });
});

/** Runs the script against a stand-in for Google's API; nothing leaves this machine. */
async function check(live, { status = 200 } = {}) {
  const requests = [];
  const server = http.createServer((request, response) => {
    requests.push(`${request.method} ${request.url.split('?')[0]}`);
    const send = (code, body) => {
      response.writeHead(code, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    if (request.url.includes('/token')) return send(200, { access_token: 'test', expires_in: 3600 });
    if (status !== 200) return send(status, { error: { message: 'refused', code: status } });
    if (request.url.includes('/releases')) {
      const release = (service, id) => ({ name: `projects/${project}/releases/${service}`, rulesetName: `projects/${project}/rulesets/${id}`, createTime: '2026-01-01T00:00:00Z' });
      return send(200, { releases: [release('cloud.firestore/other', 'other'), release('cloud.firestore', 'live')] });
    }
    if (request.url.includes('/rulesets/live')) return send(200, { source: { files: [{ name: 'firestore.rules', content: live }] } });
    return send(404, { error: { message: 'unexpected request', code: 404 } });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'check-rules-'));
  try {
    const child = spawn(process.execPath, [script], {
      env: {
        PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: home, FIREBASE_TOKEN: 'test',
        FIREBASE_RULES_URL: origin, FIREBASE_TOKEN_URL: origin, FIREBASE_AUTHPROXY_URL: origin,
      },
    });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    const code = await new Promise((resolve) => { child.on('close', resolve); });
    return { code, output, requests };
  } finally {
    server.closeAllConnections();
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test('says whether the live rules match, without writing anything', async () => {
  const same = await check(repositoryRules.replaceAll('\n', '\r\n'));
  assert.equal(same.code, 0, same.output);
  assert.match(same.output, /The live rules match/);
  assert.deepEqual(same.requests.filter((r) => !r.startsWith('GET ') && !r.includes('/token')), []);

  const lines = repositoryRules.split('\n');
  lines[9] = 'allow read, write: if true;';
  const changed = await check(lines.join('\n'));
  assert.equal(changed.code, 1, changed.output);
  assert.match(changed.output, /first at line 10:[\s\S]*live: +allow read, write: if true;/);
});

test('a refused request is an error, not a match', async () => {
  const refused = await check(repositoryRules, { status: 403 });
  assert.equal(refused.code, 2, refused.output);
  assert.match(refused.output, /Could not compare the rules/);
});
