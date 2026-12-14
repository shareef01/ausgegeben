package com.aus.ausgegeben.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class SnapshotChunksTest {
    private val header = mapOf("expenses" to emptyList<Any>(), "chunkCount" to 0)

    @Test
    fun multibyteNotesAreSplitWithoutLosingOrReorderingRows() {
        val rows = List(300) { index -> mapOf("id" to index, "note" to "界".repeat(1500)) }

        val chunks = packSnapshotChunks(rows, header)

        assertEquals(2, chunks.size)
        assertEquals(rows, chunks.flatten())
        chunks.forEach { checkSnapshotPayload(header + ("expenses" to it)) }
    }

    @Test
    fun smallRowsStillUseTheRulesRecordLimit() {
        val row = mapOf("note" to "a")
        val chunks = packSnapshotChunks(List(301) { row }, header)
        assertEquals(listOf(300, 1), chunks.map { it.size })
    }

    @Test
    fun sizeLimitRejectsOversizedMetadataAndOverBudgetChunkCount() {
        val metadata = mapOf("recurringTemplates" to List(300) { mapOf("note" to "界".repeat(1500)) })
        val row = mapOf("note" to "界".repeat(160_000))

        assertEquals("SNAPSHOT_TOO_LARGE",
            assertThrows(IllegalStateException::class.java) { checkSnapshotPayload(metadata) }.message)
        assertEquals("SNAPSHOT_TOO_LARGE", assertThrows(IllegalStateException::class.java) {
            packSnapshotChunks(List(MAX_SNAPSHOT_CHUNKS + 1) { row }, header)
        }.message)
    }
}
