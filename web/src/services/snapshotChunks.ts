import { MAX_SNAPSHOT_CHUNKS, SNAPSHOT_CHUNK_SIZE } from '@/services/restoreLimits';

// Reserve space for the document name and serialization overhead below Firestore's 1 MiB limit.
const SNAPSHOT_PAYLOAD_BYTES = 900 * 1024;
const encoder = new TextEncoder();

// Firestore storage sizing for the plain maps, arrays and scalars used by snapshots.
function firestoreBytes(value: unknown): number {
  if (typeof value === 'string') return encoder.encode(value).length + 1;
  if (typeof value === 'number') return 8;
  if (value === null || typeof value === 'boolean') return 1;
  if (Array.isArray(value)) return value.reduce<number>((total, item) => total + firestoreBytes(item), 0);
  if (typeof value === 'object' && value !== null) {
    let bytes = 32;
    for (const [key, field] of Object.entries(value)) {
      bytes += firestoreBytes(key) + firestoreBytes(field);
    }
    return bytes;
  }
  throw new Error('SNAPSHOT_INVALID_VALUE');
}

export function checkSnapshotPayload(payload: object): void {
  if (firestoreBytes(payload) > SNAPSHOT_PAYLOAD_BYTES) throw new Error('SNAPSHOT_TOO_LARGE');
}

export function packSnapshotChunks<T extends object>(rows: T[], emptyPayload: object): T[][] {
  const overhead = firestoreBytes(emptyPayload);
  const chunks: T[][] = [];
  let chunk: T[] = [];
  let bytes = overhead;
  for (const row of rows) {
    const rowBytes = firestoreBytes(row);
    if (overhead + rowBytes > SNAPSHOT_PAYLOAD_BYTES) throw new Error('SNAPSHOT_TOO_LARGE');
    if (chunk.length === SNAPSHOT_CHUNK_SIZE || bytes + rowBytes > SNAPSHOT_PAYLOAD_BYTES) {
      chunks.push(chunk);
      if (chunks.length === MAX_SNAPSHOT_CHUNKS) throw new Error('SNAPSHOT_TOO_LARGE');
      chunk = [];
      bytes = overhead;
    }
    chunk.push(row);
    bytes += rowBytes;
  }
  if (chunk.length > 0) chunks.push(chunk);
  return chunks;
}
