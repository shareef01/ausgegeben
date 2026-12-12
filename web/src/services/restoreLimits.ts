/**
 * Batch sizes shared by Replace (backupReplace.ts) and its safety snapshot
 * (backupSnapshot.ts). In their own module so neither imports the other.
 */
export const RESTORE_BATCH_CHUNK_SIZE = 400;
/**
 * Maximum records per safety-snapshot document, as enforced by the rules.
 * Snapshot packing also caps each document by its estimated UTF-8 size.
 */
export const SNAPSHOT_CHUNK_SIZE = 300;
/** Snapshot documents can be hundreds of KiB. Bound how many cleanup fetches at once. */
export const SNAPSHOT_CLEANUP_PAGE_SIZE = 20;
/**
 * Most expense or receipt chunks one snapshot may have. firestore.rules accepts only
 * chunk_0..99 and receipt_chunk_0..99, which caps how much one account can park in
 * restoreSnapshot; keep the two in step.
 */
export const MAX_SNAPSHOT_CHUNKS = 100;
