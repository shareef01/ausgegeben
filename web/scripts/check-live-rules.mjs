#!/usr/bin/env node
/**
 * Compares the Firestore rules that are live with the ones in this repository (OPS-003).
 *
 * Rules are deployed by hand, so nothing else notices a forgotten, partial or accidental
 * deploy. Read-only: it uses the same `firebase login` as `npm run deploy:rules` and
 * changes nothing.
 *
 *   npm run check:rules             compare with firestore.rules as checked out
 *   npm run check:rules -- v2.5.0   compare with a tag, branch or commit
 *
 * Exits 0 if they match, 1 if they differ, 2 if the live rules could not be read.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const RULES_FILE = 'firestore.rules';

/** A Windows checkout can deploy CRLF; that is not a difference in the rules. */
const normalize = (text) => text.replace(/\r\n/g, '\n').trimEnd();
export const checksum = (text) => createHash('sha256').update(normalize(text)).digest('hex');

/** The first line that differs, or null when both are the same rules. */
export function firstDifference(expected, live) {
  const a = normalize(expected).split('\n');
  const b = normalize(live).split('\n');
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) return { line: i + 1, expected: a[i] ?? '(end of file)', live: b[i] ?? '(end of file)' };
  }
  return null;
}

const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

/** The newest commit with exactly these rules, which tells what was deployed last. */
function commitWithRules(text) {
  try {
    const wanted = checksum(text);
    return git('log', '--all', '--format=%h %cs %s', '--', RULES_FILE).trim().split('\n')
      .find((line) => line && checksum(git('show', `${line.split(' ')[0]}:${RULES_FILE}`)) === wanted) ?? null;
  } catch {
    return null;
  }
}

async function readLiveRules(projectId) {
  // The same modules `firebase deploy` uses. firebase-tools has no command that prints the
  // live Firestore rules, so a major update may need a change here.
  const load = createRequire(import.meta.url);
  const { getProjectDefaultAccount } = load('firebase-tools/lib/auth');
  const { requireAuth } = load('firebase-tools/lib/requireAuth');
  const { listAllReleases, getRulesetContent } = load('firebase-tools/lib/gcp/rules');
  await requireAuth({ project: projectId, ...getProjectDefaultAccount(ROOT) });
  const name = `projects/${projectId}/releases/cloud.firestore`;
  const release = (await listAllReleases(projectId)).find((item) => item.name === name);
  if (!release) throw new Error(`No Firestore rules are released in ${projectId}.`);
  const files = await getRulesetContent(release.rulesetName);
  if (files.length !== 1) throw new Error(`Expected one live rules file, found ${files.length}.`);
  return { text: files[0].content, updated: release.updateTime ?? release.createTime };
}

async function main() {
  const ref = process.argv[2];
  if (ref?.startsWith('-')) throw new Error(`Unknown option ${ref}. Usage: npm run check:rules -- [tag, branch or commit]`);
  const expected = ref ? git('show', `${ref}:${RULES_FILE}`) : readFileSync(path.join(ROOT, RULES_FILE), 'utf8');
  const projectId = JSON.parse(readFileSync(path.join(ROOT, '.firebaserc'), 'utf8')).projects.default;
  const live = await readLiveRules(projectId);
  const where = ref ? `${RULES_FILE} at ${ref}` : `${RULES_FILE} as checked out`;
  console.log(`live rules of ${projectId}  sha256 ${checksum(live.text)}  (released ${live.updated})`);
  console.log(`${where}  sha256 ${checksum(expected)}`);
  const difference = firstDifference(expected, live.text);
  if (!difference) {
    console.log('✓ The live rules match.');
    return 0;
  }
  console.log(`✗ The live rules differ, first at line ${difference.line}:`);
  console.log(`    repository: ${difference.expected.trim()}`);
  console.log(`    live:       ${difference.live.trim()}`);
  const commit = commitWithRules(live.text);
  console.log(commit ? `  They match commit ${commit}` : '  They match no commit in this clone.');
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => { process.exitCode = code; },
    (error) => {
      console.error(`Could not compare the rules: ${error.message}`);
      process.exitCode = 2;
    },
  );
}
