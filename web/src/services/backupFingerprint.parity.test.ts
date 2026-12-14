import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateBackup } from './backupFormat';
import { computeBackupFingerprint } from './backupReplace';

/**
 * Web half of the backup-fingerprint cross-platform parity contract (PE-15).
 *
 * Reads `testdata/backup-fingerprint-parity.json` — the *same file* read by Android's
 * `BackupFingerprintParityTest.kt` — and validates each backup through `validateBackup`
 * before computing `computeBackupFingerprint` so both clients agree byte-for-byte on backup
 * identity regardless of omitted optional preferences or mixed-case IDs.
 */

const fixture = JSON.parse(
  readFileSync(resolve(process.cwd(), '../testdata/backup-fingerprint-parity.json'), 'utf8'),
) as {
  format: string;
  version: number;
  cases: Array<{
    name: string;
    backup: unknown;
    expectedFingerprint: string;
  }>;
};

describe('backup fingerprint cross-platform parity (PE-15)', () => {
  for (const entry of fixture.cases) {
    it(entry.name, async () => {
      const parsed = validateBackup(entry.backup);
      expect(parsed.valid, parsed.valid ? '' : parsed.errors.join('; ')).toBe(true);
      if (!parsed.valid) return;
      expect(await computeBackupFingerprint(parsed.backup)).toBe(entry.expectedFingerprint);
    });
  }
});
