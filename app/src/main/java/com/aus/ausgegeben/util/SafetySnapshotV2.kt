package com.aus.ausgegeben.util

import com.aus.ausgegeben.data.SyncedPreferences
import com.aus.ausgegeben.data.entity.Category
import com.aus.ausgegeben.data.entity.CategoryBudget
import com.aus.ausgegeben.data.entity.Expense
import com.aus.ausgegeben.data.entity.RecurringTemplate
import java.math.BigDecimal
import java.security.MessageDigest

/**
 * Dual-reader support for the v2 chunked-metadata safety snapshot format (PE-14).
 *
 * No v2 writer is enabled yet. Both Android and Web stage identical v2 manifest and chunk
 * validation first, locked together by `testdata/snapshot-v2-parity.json`, before any future
 * Rules marker or v2 writer is introduced.
 *
 * Mirrors web/src/services/safetySnapshotV2.ts — keep both in sync.
 */
object SafetySnapshotV2 {
    private val CHUNK_DOC_ID = Regex("^[a-z0-9_]{1,64}$")
    private val HEX_64 = Regex("^[0-9a-f]{64}$")
    private const val MAX_SMALL_SECTION_ROWS = 500
    private const val MAX_LEDGER_SECTION_ROWS = 30_000

    data class ChunkEntry(
        val docId: String,
        val chunkIndex: Int,
        val rowCount: Int,
        val sha256: String,
    )

    data class SectionManifest(
        val totalRows: Int,
        val chunks: List<ChunkEntry>,
    )

    data class Sections(
        val categories: SectionManifest,
        val categoryBudgets: SectionManifest?,
        val recurringTemplates: SectionManifest?,
        val expenses: SectionManifest,
        val recurringReceipts: SectionManifest,
    )

    data class Manifest(
        val snapshotFormatVersion: Int,
        val operationId: String,
        val preferences: SyncedPreferences?,
        val sections: Sections,
    )

    data class ReadResult(
        val operationId: String,
        val categories: List<Category>,
        val categoryBudgets: List<CategoryBudget>?,
        val recurringTemplates: List<RecurringTemplate>?,
        val expenses: List<Expense>,
        val expenseLegacyFields: Map<String, Map<String, Any>>,
        val recurringReceipts: List<OccurrenceReceipt>,
        val preferences: SyncedPreferences?,
    )

    private fun fail(path: String, reason: String): Nothing =
        throw SafetySnapshot.InvalidSnapshotException(path, reason)

    private fun encodeCanonicalString(str: String): String {
        val sb = StringBuilder(str.length + 2)
        sb.append('"')
        for (ch in str) {
            when (ch) {
                '"' -> sb.append("\\\"")
                '\\' -> sb.append("\\\\")
                '\b' -> sb.append("\\b")
                '\u000C' -> sb.append("\\f")
                '\n' -> sb.append("\\n")
                '\r' -> sb.append("\\r")
                '\t' -> sb.append("\\t")
                else -> if (ch.code < 0x20) {
                    sb.append(String.format("\\u%04x", ch.code))
                } else {
                    sb.append(ch)
                }
            }
        }
        sb.append('"')
        return sb.toString()
    }

    /**
     * Shared canonical UTF-8 JSON encoding used for v2 chunk SHA-256 digests.
     * Byte-for-byte identical to `canonicalSnapshotJson` in `web/src/services/safetySnapshotV2.ts`.
     */
    fun canonicalSnapshotJson(value: Any?): String = when (value) {
        null -> "null"
        is Boolean -> if (value) "true" else "false"
        is Number -> {
            val d = value.toDouble()
            if (!d.isFinite()) fail("canonical", "non-finite number")
            if (d == 0.0) {
                "0"
            } else {
                val asLong = d.toLong()
                if (asLong.toDouble() == d && d >= -9007199254740991.0 && d <= 9007199254740991.0) {
                    asLong.toString()
                } else {
                    BigDecimal.valueOf(d).stripTrailingZeros().toPlainString()
                }
            }
        }
        is String -> encodeCanonicalString(value)
        is List<*> -> value.joinToString(prefix = "[", postfix = "]", separator = ",") { canonicalSnapshotJson(it) }
        is Map<*, *> -> {
            val keys = value.keys.map { key ->
                key as? String ?: fail("canonical", "non-string map key")
            }.sorted()
            keys.joinToString(prefix = "{", postfix = "}", separator = ",") { key ->
                "${encodeCanonicalString(key)}:${canonicalSnapshotJson(value[key])}"
            }
        }
        else -> fail("canonical", "unsupported value type ${value::class.simpleName}")
    }

    fun snapshotChunkDigest(rows: List<*>): String {
        val bytes = canonicalSnapshotJson(rows).toByteArray(Charsets.UTF_8)
        val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
        return digest.joinToString("") { "%02x".format(it) }
    }

    /** Returns 1 for legacy/v1 snapshots, 2 for v2 manifests, and fails closed on anything else. */
    fun snapshotFormatVersion(meta: Map<String, Any?>): Int {
        val raw = meta["snapshotFormatVersion"] ?: return 1
        if (raw is Number) {
            val d = raw.toDouble()
            if (d == 1.0) return 1
            if (d == 2.0) return 2
        }
        fail("meta.snapshotFormatVersion", "unsupported snapshot format version \"$raw\"")
    }

    private fun parseIntIn(source: Map<String, Any?>, key: String, path: String, min: Int, max: Int): Int {
        val raw = source[key] ?: fail("$path.$key", "expected an integer")
        if (raw !is Number) fail("$path.$key", "expected an integer")
        val d = raw.toDouble()
        val l = d.toLong()
        if (!d.isFinite() || l.toDouble() != d) fail("$path.$key", "expected an integer")
        if (l < min || l > max) fail("$path.$key", "outside $min..$max")
        return l.toInt()
    }

    @Suppress("UNCHECKED_CAST")
    private fun asStringMap(value: Any?, path: String): Map<String, Any?> {
        val map = value as? Map<*, *> ?: fail(path, "expected an object")
        return map.entries.filter { it.key is String }.associate { it.key as String to it.value }
    }

    private fun parseSectionManifest(
        sections: Map<String, Any?>,
        key: String,
        maxRows: Int,
        optional: Boolean,
        seenDocIds: MutableSet<String>,
    ): SectionManifest? {
        val path = "meta.sections.$key"
        val raw = sections[key]
        if (raw == null) {
            if (optional) return null
            fail(path, "missing")
        }
        val sectionMap = asStringMap(raw, path)
        val totalRows = parseIntIn(sectionMap, "totalRows", path, 0, maxRows)
        val rawChunks = sectionMap["chunks"] as? List<*> ?: fail("$path.chunks", "expected an array")
        if (rawChunks.size > SafetySnapshot.MAX_CHUNKS) {
            fail("$path.chunks", "more than ${SafetySnapshot.MAX_CHUNKS} chunks")
        }

        var summedRows = 0
        val chunks = rawChunks.mapIndexed { index, element ->
            val entryPath = "$path.chunks[$index]"
            val entryMap = asStringMap(element, entryPath)
            val docId = entryMap["docId"] as? String
            if (docId == null || !CHUNK_DOC_ID.matches(docId)) {
                fail("$entryPath.docId", "invalid chunk document id")
            }
            if (!seenDocIds.add(docId)) {
                fail("$entryPath.docId", "duplicate chunk document id \"$docId\"")
            }
            val chunkIndex = parseIntIn(entryMap, "chunkIndex", entryPath, 0, SafetySnapshot.MAX_CHUNKS)
            if (chunkIndex != index) fail("$entryPath.chunkIndex", "expected $index, got $chunkIndex")
            val rowCount = parseIntIn(entryMap, "rowCount", entryPath, 0, SafetySnapshot.MAX_ROWS_PER_CHUNK)
            val sha256 = entryMap["sha256"] as? String
            if (sha256 == null || !HEX_64.matches(sha256)) {
                fail("$entryPath.sha256", "expected a 64-character lowercase SHA-256 hex digest")
            }
            summedRows += rowCount
            ChunkEntry(docId, chunkIndex, rowCount, sha256)
        }

        if (summedRows != totalRows) {
            fail("$path.totalRows", "declares $totalRows rows but chunks sum to $summedRows")
        }
        return SectionManifest(totalRows, chunks)
    }

    fun parseManifestV2(meta: Map<String, Any?>): Manifest {
        if (snapshotFormatVersion(meta) != 2) {
            fail("meta.snapshotFormatVersion", "expected version 2")
        }
        val operationId = SafetySnapshot.operationId(meta)
        val preferences = SafetySnapshot.preferences(meta)
        val rawSections = meta["sections"] ?: fail("meta.sections", "missing or not an object")
        val sectionsMap = asStringMap(rawSections, "meta.sections")

        val seenDocIds = mutableSetOf<String>()
        return Manifest(
            snapshotFormatVersion = 2,
            operationId = operationId,
            preferences = preferences,
            sections = Sections(
                categories = parseSectionManifest(sectionsMap, "categories", MAX_SMALL_SECTION_ROWS, false, seenDocIds)!!,
                categoryBudgets = parseSectionManifest(sectionsMap, "categoryBudgets", MAX_SMALL_SECTION_ROWS, true, seenDocIds),
                recurringTemplates = parseSectionManifest(sectionsMap, "recurringTemplates", MAX_SMALL_SECTION_ROWS, true, seenDocIds),
                expenses = parseSectionManifest(sectionsMap, "expenses", MAX_LEDGER_SECTION_ROWS, false, seenDocIds)!!,
                recurringReceipts = parseSectionManifest(sectionsMap, "recurringReceipts", MAX_LEDGER_SECTION_ROWS, false, seenDocIds)!!,
            ),
        )
    }

    private suspend fun <T> readSectionChunks(
        operationId: String,
        section: SectionManifest,
        fieldKey: String,
        loadChunk: suspend (String) -> Map<String, Any?>?,
        parseRows: (Map<String, Any?>, String) -> List<T>,
    ): List<T> {
        val out = mutableListOf<T>()
        for (entry in section.chunks) {
            val chunk = loadChunk(entry.docId)
            if (chunk == null || chunk["operationId"] != operationId) {
                fail(entry.docId, "SNAPSHOT_CHUNK_MISSING_OR_CHANGED")
            }
            SafetySnapshot.checkChunkHeader(chunk, entry.docId, entry.chunkIndex, section.chunks.size)
            val rawRows = chunk[fieldKey] as? List<*> ?: fail("${entry.docId}.$fieldKey", "expected an array")
            if (rawRows.size != entry.rowCount) {
                fail("${entry.docId}.$fieldKey", "manifest declares ${entry.rowCount} rows but ${rawRows.size} were read")
            }
            val actualDigest = snapshotChunkDigest(rawRows)
            if (actualDigest != entry.sha256) {
                fail("${entry.docId}.sha256", "chunk digest mismatch")
            }
            out += parseRows(chunk, entry.docId)
        }
        SafetySnapshot.requireCount(section.totalRows, out.size, "meta.sections.$fieldKey.totalRows")
        return out
    }

    suspend fun readSnapshotV2(
        meta: Map<String, Any?>,
        loadChunk: suspend (String) -> Map<String, Any?>?,
        legacyOf: (Map<String, Any?>) -> Map<String, Any>,
        expected: ReplacePlanner.SnapshotMeta? = null,
    ): ReadResult {
        val manifest = parseManifestV2(meta)
        val sections = manifest.sections

        SafetySnapshot.requireCount(expected?.chunkCount, sections.expenses.chunks.size, "meta.sections.expenses.chunks")
        SafetySnapshot.requireCount(expected?.totalExpenses, sections.expenses.totalRows, "meta.sections.expenses.totalRows")
        SafetySnapshot.requireCount(expected?.totalCategories, sections.categories.totalRows, "meta.sections.categories.totalRows")
        SafetySnapshot.requireCount(expected?.receiptChunkCount, sections.recurringReceipts.chunks.size, "meta.sections.recurringReceipts.chunks")
        SafetySnapshot.requireCount(expected?.totalReceipts, sections.recurringReceipts.totalRows, "meta.sections.recurringReceipts.totalRows")

        val categories = readSectionChunks(
            manifest.operationId, sections.categories, "categories", loadChunk,
        ) { chunk, path -> SafetySnapshot.categories(chunk, path) }
        val categoryBudgets = sections.categoryBudgets?.let { section ->
            readSectionChunks(manifest.operationId, section, "categoryBudgets", loadChunk) { chunk, path ->
                SafetySnapshot.budgets(chunk, path).orEmpty()
            }
        }
        val recurringTemplates = sections.recurringTemplates?.let { section ->
            readSectionChunks(manifest.operationId, section, "recurringTemplates", loadChunk) { chunk, path ->
                SafetySnapshot.templates(chunk, path).orEmpty()
            }
        }
        val expenseRows = readSectionChunks(
            manifest.operationId, sections.expenses, "expenses", loadChunk,
        ) { chunk, path -> SafetySnapshot.expenses(chunk, path, legacyOf) }
        val expenses = mutableListOf<Expense>()
        val expenseLegacyFields = mutableMapOf<String, Map<String, Any>>()
        for (row in expenseRows) {
            expenses += row.expense
            if (row.legacy.isNotEmpty()) expenseLegacyFields[row.expense.id] = row.legacy
        }
        val recurringReceipts = readSectionChunks(
            manifest.operationId, sections.recurringReceipts, "recurringReceipts", loadChunk,
        ) { chunk, path -> SafetySnapshot.receipts(chunk["recurringReceipts"], "$path.recurringReceipts") }

        SafetySnapshot.checkUniqueIds(categories.map { it.id }, "categories")
        SafetySnapshot.checkUniqueIds(categoryBudgets?.map { it.categoryId }, "categoryBudgets")
        SafetySnapshot.checkUniqueIds(recurringTemplates?.map { it.id }, "recurringTemplates")
        SafetySnapshot.checkUniqueIds(expenses.map { it.id }, "expenses")
        SafetySnapshot.checkUniqueIds(recurringReceipts.map { it.id }, "recurringReceipts")

        val categoryIds = categories.map { it.id }.toSet()
        categoryBudgets?.forEachIndexed { index, budget ->
            if (budget.categoryId !in categoryIds) {
                fail("categoryBudgets[$index].categoryId", "unknown category \"${budget.categoryId}\"")
            }
        }
        recurringTemplates?.forEachIndexed { index, template ->
            if (template.categoryId !in categoryIds) {
                fail("recurringTemplates[$index].categoryId", "unknown category \"${template.categoryId}\"")
            }
        }

        return ReadResult(
            operationId = manifest.operationId,
            categories = categories,
            categoryBudgets = categoryBudgets,
            recurringTemplates = recurringTemplates,
            expenses = expenses,
            expenseLegacyFields = expenseLegacyFields,
            recurringReceipts = recurringReceipts,
            preferences = manifest.preferences,
        )
    }
}
