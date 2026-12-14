import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { InvalidSnapshotError } from './safetySnapshot';
import {
  canonicalSnapshotJson,
  readSnapshotV2,
  snapshotChunkDigest,
  snapshotFormatVersion,
} from './safetySnapshotV2';

/**
 * Web half of the v2 chunked-metadata safety-snapshot parity contract (PE-14).
 *
 * Reads `testdata/snapshot-v2-parity.json` — the *same file* read by Android's
 * `SafetySnapshotV2ParityTest.kt` — so both dual-reader implementations stay locked together
 * on canonical UTF-8 JSON serialization, SHA-256 chunk digests, manifest validation, and
 * cross-section reference checks before any future v2 writer is enabled.
 */

const fixture = JSON.parse(
  readFileSync(resolve(process.cwd(), '../testdata/snapshot-v2-parity.json'), 'utf8'),
) as {
  format: string;
  version: number;
  canonicalVectors: Array<{
    name: string;
    input: unknown;
    canonical: string;
    sha256: string;
  }>;
  cases: Array<{
    name: string;
    expect: 'accept' | 'reject';
    path?: string;
    counts?: {
      categories: number;
      categoryBudgets: number;
      recurringTemplates: number;
      expenses: number;
      recurringReceipts: number;
    };
    meta: Record<string, unknown>;
    chunks: Record<string, Record<string, unknown>>;
  }>;
};

describe('safetySnapshotV2 cross-platform parity (PE-14)', () => {
  it('defaults absent or version-1 metadata to format version 1', () => {
    expect(snapshotFormatVersion({})).toBe(1);
    expect(snapshotFormatVersion({ snapshotFormatVersion: null })).toBe(1);
    expect(snapshotFormatVersion({ snapshotFormatVersion: 1 })).toBe(1);
    expect(snapshotFormatVersion({ snapshotFormatVersion: 2 })).toBe(2);
    expect(() => snapshotFormatVersion({ snapshotFormatVersion: '2' })).toThrow(InvalidSnapshotError);
  });

  it('normalizes -0 to 0 in canonical serialization', () => {
    expect(canonicalSnapshotJson(-0)).toBe('0');
  });

  for (const vector of fixture.canonicalVectors) {
    it(`canonical vector: ${vector.name}`, async () => {
      expect(canonicalSnapshotJson(vector.input)).toBe(vector.canonical);
      if (Array.isArray(vector.input)) {
        expect(await snapshotChunkDigest(vector.input)).toBe(vector.sha256);
      }
    });
  }

  for (const entry of fixture.cases) {
    it(entry.name, async () => {
      const loadChunk = async (docId: string) => entry.chunks[docId] ?? null;
      if (entry.expect === 'accept') {
        const result = await readSnapshotV2(entry.meta, loadChunk);
        expect(result.categories).toHaveLength(entry.counts!.categories);
        expect(result.categoryBudgets).toHaveLength(entry.counts!.categoryBudgets);
        expect(result.recurringTemplates).toHaveLength(entry.counts!.recurringTemplates);
        expect(result.expenses).toHaveLength(entry.counts!.expenses);
        expect(result.recurringReceipts).toHaveLength(entry.counts!.recurringReceipts);
      } else {
        try {
          await readSnapshotV2(entry.meta, loadChunk);
          expect.unreachable(`expected ${entry.name} to reject at ${entry.path}`);
        } catch (err) {
          expect(err).toBeInstanceOf(InvalidSnapshotError);
          expect((err as InvalidSnapshotError).path).toBe(entry.path);
        }
      }
    });
  }
});
