import type { Category, Expense, SyncedPreferences } from '@/models/types';
import type { CategoryBudget } from '@/services/categoryBudgets';
import type { RecurringTemplate } from '@/services/recurrence';
import type { OccurrenceReceipt } from '@/services/recurringBackupSection';
import * as safety from '@/services/safetySnapshot';

export interface ExpectedSnapshotCounts {
  chunkCount?: number;
  totalExpenses?: number;
  totalCategories?: number;
  receiptChunkCount?: number;
  totalReceipts?: number;
}

/**
 * Dual-reader support for the v2 chunked-metadata safety snapshot format (PE-14).
 *
 * No v2 writer is enabled yet. Both Web and Android stage identical v2 manifest and chunk
 * validation first, locked together by `testdata/snapshot-v2-parity.json`, before any future
 * Rules marker or v2 writer is introduced.
 *
 * Mirrors app/src/main/java/com/aus/ausgegeben/util/SafetySnapshotV2.kt — keep both in sync.
 */

const CHUNK_DOC_ID = /^[a-z0-9_]{1,64}$/;
const HEX_64 = /^[0-9a-f]{64}$/;
const MAX_SMALL_SECTION_ROWS = 500;
const MAX_LEDGER_SECTION_ROWS = 30_000;

type Row = Record<string, unknown>;

export interface SnapshotV2ChunkEntry {
  docId: string;
  chunkIndex: number;
  rowCount: number;
  sha256: string;
}

export interface SnapshotV2SectionManifest {
  totalRows: number;
  chunks: SnapshotV2ChunkEntry[];
}

export interface SnapshotManifestV2 {
  snapshotFormatVersion: 2;
  operationId: string;
  preferences: SyncedPreferences | null;
  sections: {
    categories: SnapshotV2SectionManifest;
    categoryBudgets: SnapshotV2SectionManifest | null;
    recurringTemplates: SnapshotV2SectionManifest | null;
    expenses: SnapshotV2SectionManifest;
    recurringReceipts: SnapshotV2SectionManifest;
  };
}

export interface SnapshotV2ReadResult {
  operationId: string;
  expenses: Expense[];
  categories: Category[];
  preferences: SyncedPreferences | null;
  categoryBudgets?: CategoryBudget[];
  recurringTemplates?: RecurringTemplate[];
  recurringReceipts: OccurrenceReceipt[];
}

function fail(path: string, reason: string): never {
  throw new safety.InvalidSnapshotError(path, reason);
}

function isRow(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function encodeCanonicalString(str: string): string {
  let out = '"';
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code === 0x22) out += '\\"';
    else if (code === 0x5c) out += '\\\\';
    else if (code === 0x08) out += '\\b';
    else if (code === 0x0c) out += '\\f';
    else if (code === 0x0a) out += '\\n';
    else if (code === 0x0d) out += '\\r';
    else if (code === 0x09) out += '\\t';
    else if (code < 0x20) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else out += str[i];
  }
  return `${out}"`;
}

/**
 * Shared canonical UTF-8 JSON encoding used for v2 chunk SHA-256 digests.
 *
 * Rules:
 * - Objects emit keys sorted by UTF-16 code unit order (excluding `undefined` values).
 * - Finite numbers normalize `-0` to `0`, integers have no decimal point, and non-integers
 *   use shortest exact decimal form.
 * - Strings use minimal RFC 8259 escapes and raw UTF-8 for all non-ASCII characters.
 * - No insignificant whitespace.
 */
export function canonicalSnapshotJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail('canonical', 'non-finite number');
    if (Object.is(value, -0) || value === 0) return '0';
    return String(value);
  }
  if (typeof value === 'string') return encodeCanonicalString(value);
  if (Array.isArray(value)) {
    return `[${value.map(item => canonicalSnapshotJson(item)).join(',')}]`;
  }
  if (isRow(value)) {
    const keys = Object.keys(value)
      .filter(key => value[key] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${keys.map(key => `${encodeCanonicalString(key)}:${canonicalSnapshotJson(value[key])}`).join(',')}}`;
  }
  fail('canonical', `unsupported value type ${typeof value}`);
}

export async function snapshotChunkDigest(rows: readonly unknown[]): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalSnapshotJson(rows));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** Returns 1 for legacy/v1 snapshots, 2 for v2 manifests, and fails closed on anything else. */
export function snapshotFormatVersion(meta: Row): 1 | 2 {
  const raw = meta.snapshotFormatVersion;
  if (raw === undefined || raw === null || raw === 1) return 1;
  if (raw === 2) return 2;
  fail('meta.snapshotFormatVersion', `unsupported snapshot format version "${String(raw)}"`);
}

function parseIntIn(source: Row, key: string, path: string, min: number, max: number): number {
  const value = source[key];
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    fail(`${path}.${key}`, 'expected an integer');
  }
  if (value < min || value > max) fail(`${path}.${key}`, `outside ${min}..${max}`);
  return value;
}

function parseSectionManifest(
  sections: Row,
  key: string,
  maxRows: number,
  optional: boolean,
  seenDocIds: Set<string>,
): SnapshotV2SectionManifest | null {
  const path = `meta.sections.${key}`;
  const raw = sections[key];
  if (raw === undefined || raw === null) {
    if (optional) return null;
    fail(path, 'missing');
  }
  if (!isRow(raw)) fail(path, 'expected an object');
  const totalRows = parseIntIn(raw, 'totalRows', path, 0, maxRows);
  const rawChunks = raw.chunks;
  if (!Array.isArray(rawChunks)) fail(`${path}.chunks`, 'expected an array');
  if (rawChunks.length > safety.SNAPSHOT_MAX_CHUNKS) {
    fail(`${path}.chunks`, `more than ${safety.SNAPSHOT_MAX_CHUNKS} chunks`);
  }

  let summedRows = 0;
  const chunks: SnapshotV2ChunkEntry[] = rawChunks.map((entry, index) => {
    const entryPath = `${path}.chunks[${index}]`;
    if (!isRow(entry)) fail(entryPath, 'expected an object');
    const docId = entry.docId;
    if (typeof docId !== 'string' || !CHUNK_DOC_ID.test(docId)) {
      fail(`${entryPath}.docId`, 'invalid chunk document id');
    }
    if (seenDocIds.has(docId)) fail(`${entryPath}.docId`, `duplicate chunk document id "${docId}"`);
    seenDocIds.add(docId);
    const chunkIndex = parseIntIn(entry, 'chunkIndex', entryPath, 0, safety.SNAPSHOT_MAX_CHUNKS);
    if (chunkIndex !== index) fail(`${entryPath}.chunkIndex`, `expected ${index}, got ${chunkIndex}`);
    const rowCount = parseIntIn(entry, 'rowCount', entryPath, 0, safety.SNAPSHOT_MAX_ROWS_PER_CHUNK);
    const sha256 = entry.sha256;
    if (typeof sha256 !== 'string' || !HEX_64.test(sha256)) {
      fail(`${entryPath}.sha256`, 'expected a 64-character lowercase SHA-256 hex digest');
    }
    summedRows += rowCount;
    return { docId, chunkIndex, rowCount, sha256 };
  });

  if (summedRows !== totalRows) {
    fail(`${path}.totalRows`, `declares ${totalRows} rows but chunks sum to ${summedRows}`);
  }
  return { totalRows, chunks };
}

export function parseManifestV2(meta: Row): SnapshotManifestV2 {
  if (snapshotFormatVersion(meta) !== 2) {
    fail('meta.snapshotFormatVersion', 'expected version 2');
  }
  const operationId = safety.operationId(meta);
  const preferences = safety.preferences(meta);
  const rawSections = meta.sections;
  if (!isRow(rawSections)) fail('meta.sections', 'missing or not an object');

  const seenDocIds = new Set<string>();
  return {
    snapshotFormatVersion: 2,
    operationId,
    preferences,
    sections: {
      categories: parseSectionManifest(rawSections, 'categories', MAX_SMALL_SECTION_ROWS, false, seenDocIds)!,
      categoryBudgets: parseSectionManifest(rawSections, 'categoryBudgets', MAX_SMALL_SECTION_ROWS, true, seenDocIds),
      recurringTemplates: parseSectionManifest(rawSections, 'recurringTemplates', MAX_SMALL_SECTION_ROWS, true, seenDocIds),
      expenses: parseSectionManifest(rawSections, 'expenses', MAX_LEDGER_SECTION_ROWS, false, seenDocIds)!,
      recurringReceipts: parseSectionManifest(rawSections, 'recurringReceipts', MAX_LEDGER_SECTION_ROWS, false, seenDocIds)!,
    },
  };
}

async function readSectionChunks<T>(
  operationId: string,
  section: SnapshotV2SectionManifest,
  fieldKey: string,
  loadChunk: (docId: string) => Promise<Row | null>,
  parseRows: (chunk: Row, path: string) => T[],
): Promise<T[]> {
  const out: T[] = [];
  for (const entry of section.chunks) {
    const chunk = await loadChunk(entry.docId);
    if (!chunk || chunk.operationId !== operationId) {
      fail(entry.docId, 'SNAPSHOT_CHUNK_MISSING_OR_CHANGED');
    }
    safety.checkChunkHeader(chunk, entry.docId, entry.chunkIndex, section.chunks.length);
    const rawRows = chunk[fieldKey];
    if (!Array.isArray(rawRows)) fail(`${entry.docId}.${fieldKey}`, 'expected an array');
    if (rawRows.length !== entry.rowCount) {
      fail(`${entry.docId}.${fieldKey}`, `manifest declares ${entry.rowCount} rows but ${rawRows.length} were read`);
    }
    const actualDigest = await snapshotChunkDigest(rawRows);
    if (actualDigest !== entry.sha256) {
      fail(`${entry.docId}.sha256`, 'chunk digest mismatch');
    }
    out.push(...parseRows(chunk, entry.docId));
  }
  safety.requireCount(section.totalRows, out.length, `meta.sections.${fieldKey}.totalRows`);
  return out;
}

export async function readSnapshotV2(
  meta: Row,
  loadChunk: (docId: string) => Promise<Row | null>,
  expected?: ExpectedSnapshotCounts,
): Promise<SnapshotV2ReadResult> {
  const manifest = parseManifestV2(meta);
  const { sections } = manifest;

  safety.requireCount(expected?.chunkCount ?? null, sections.expenses.chunks.length, 'meta.sections.expenses.chunks');
  safety.requireCount(expected?.totalExpenses ?? null, sections.expenses.totalRows, 'meta.sections.expenses.totalRows');
  safety.requireCount(expected?.totalCategories ?? null, sections.categories.totalRows, 'meta.sections.categories.totalRows');
  safety.requireCount(expected?.receiptChunkCount ?? null, sections.recurringReceipts.chunks.length, 'meta.sections.recurringReceipts.chunks');
  safety.requireCount(expected?.totalReceipts ?? null, sections.recurringReceipts.totalRows, 'meta.sections.recurringReceipts.totalRows');

  const categories = await readSectionChunks(
    manifest.operationId, sections.categories, 'categories', loadChunk,
    (chunk, path) => safety.categories(chunk, path),
  );
  const categoryBudgets = sections.categoryBudgets
    ? await readSectionChunks(
      manifest.operationId, sections.categoryBudgets, 'categoryBudgets', loadChunk,
      (chunk, path) => safety.budgets(chunk, path) ?? [],
    )
    : undefined;
  const recurringTemplates = sections.recurringTemplates
    ? await readSectionChunks(
      manifest.operationId, sections.recurringTemplates, 'recurringTemplates', loadChunk,
      (chunk, path) => safety.templates(chunk, path) ?? [],
    )
    : undefined;
  const expenses = await readSectionChunks(
    manifest.operationId, sections.expenses, 'expenses', loadChunk,
    (chunk, path) => safety.expenses(chunk, path),
  );
  const recurringReceipts = await readSectionChunks(
    manifest.operationId, sections.recurringReceipts, 'recurringReceipts', loadChunk,
    (chunk, path) => safety.receipts(chunk.recurringReceipts, `${path}.recurringReceipts`),
  );

  safety.checkUniqueIds(categories.map(row => row.id), 'categories');
  safety.checkUniqueIds(categoryBudgets?.map(row => row.categoryId), 'categoryBudgets');
  safety.checkUniqueIds(recurringTemplates?.map(row => row.id), 'recurringTemplates');
  safety.checkUniqueIds(expenses.map(row => row.id), 'expenses');
  safety.checkUniqueIds(recurringReceipts.map(row => row.id), 'recurringReceipts');

  const categoryIds = new Set(categories.map(row => row.id));
  if (categoryBudgets) {
    categoryBudgets.forEach((budget, index) => {
      if (!categoryIds.has(budget.categoryId)) {
        fail(`categoryBudgets[${index}].categoryId`, `unknown category "${budget.categoryId}"`);
      }
    });
  }
  if (recurringTemplates) {
    recurringTemplates.forEach((template, index) => {
      if (!categoryIds.has(template.categoryId)) {
        fail(`recurringTemplates[${index}].categoryId`, `unknown category "${template.categoryId}"`);
      }
    });
  }

  return {
    operationId: manifest.operationId,
    categories,
    categoryBudgets,
    recurringTemplates,
    expenses,
    recurringReceipts,
    preferences: manifest.preferences,
  };
}
