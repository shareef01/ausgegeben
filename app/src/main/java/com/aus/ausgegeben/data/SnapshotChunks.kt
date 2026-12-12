package com.aus.ausgegeben.data

// Reserve space for the document name and serialization overhead below Firestore's 1 MiB limit.
private const val SNAPSHOT_PAYLOAD_BYTES = 900 * 1024

// Firestore storage sizing for the plain maps, arrays and scalars used by snapshots.
private fun firestoreBytes(value: Any?): Long = when (value) {
    is String -> value.toByteArray(Charsets.UTF_8).size + 1L
    is Number -> 8L
    is Boolean, null -> 1L
    is List<*> -> value.sumOf(::firestoreBytes)
    is Map<*, *> -> 32L + value.entries.sumOf { (key, field) ->
        firestoreBytes(key) + firestoreBytes(field)
    }
    else -> error("SNAPSHOT_INVALID_VALUE")
}

internal fun checkSnapshotPayload(payload: Map<String, Any?>) {
    check(firestoreBytes(payload) <= SNAPSHOT_PAYLOAD_BYTES) { "SNAPSHOT_TOO_LARGE" }
}

internal fun <T : Map<String, Any?>> packSnapshotChunks(
    rows: List<T>,
    emptyPayload: Map<String, Any?>,
): List<List<T>> {
    val overhead = firestoreBytes(emptyPayload)
    val chunks = mutableListOf<List<T>>()
    var chunk = mutableListOf<T>()
    var bytes = overhead
    for (row in rows) {
        val rowBytes = firestoreBytes(row)
        check(overhead + rowBytes <= SNAPSHOT_PAYLOAD_BYTES) { "SNAPSHOT_TOO_LARGE" }
        if (chunk.size == SNAPSHOT_CHUNK_SIZE || bytes + rowBytes > SNAPSHOT_PAYLOAD_BYTES) {
            chunks.add(chunk)
            check(chunks.size < MAX_SNAPSHOT_CHUNKS) { "SNAPSHOT_TOO_LARGE" }
            chunk = mutableListOf()
            bytes = overhead
        }
        chunk.add(row)
        bytes += rowBytes
    }
    if (chunk.isNotEmpty()) chunks.add(chunk)
    return chunks
}
