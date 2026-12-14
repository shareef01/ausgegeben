package com.aus.ausgegeben.util

import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.security.MessageDigest

/**
 * Android half of the v2 chunked-metadata safety-snapshot parity contract (PE-14).
 *
 * Reads `testdata/snapshot-v2-parity.json` — the *same file* read by Web's
 * `safetySnapshotV2.parity.test.ts` — so both dual-reader implementations stay locked together
 * on canonical UTF-8 JSON serialization, SHA-256 chunk digests, manifest validation, and
 * cross-section reference checks before any future v2 writer is enabled.
 */
class SafetySnapshotV2ParityTest {

    private val fixture: JSONObject = JSONObject(
        checkNotNull(javaClass.classLoader!!.getResourceAsStream("snapshot-v2-parity.json"))
            .bufferedReader()
            .use { it.readText() },
    )

    @Test
    fun `format version detection defaults v1 and rejects unknown versions`() {
        assertEquals(1, SafetySnapshotV2.snapshotFormatVersion(emptyMap()))
        assertEquals(1, SafetySnapshotV2.snapshotFormatVersion(mapOf("snapshotFormatVersion" to null)))
        assertEquals(1, SafetySnapshotV2.snapshotFormatVersion(mapOf("snapshotFormatVersion" to 1L)))
        assertEquals(2, SafetySnapshotV2.snapshotFormatVersion(mapOf("snapshotFormatVersion" to 2L)))
        try {
            SafetySnapshotV2.snapshotFormatVersion(mapOf("snapshotFormatVersion" to "2"))
            fail("expected string version to be rejected")
        } catch (e: SafetySnapshot.InvalidSnapshotException) {
            assertEquals("meta.snapshotFormatVersion", e.path)
        }
    }

    @Test
    fun `canonical serialization and SHA-256 digests match shared golden vectors`() {
        assertEquals("0", SafetySnapshotV2.canonicalSnapshotJson(-0.0))
        val vectors = fixture.getJSONArray("canonicalVectors")
        assertTrue(vectors.length() > 0)
        for (i in 0 until vectors.length()) {
            val v = vectors.getJSONObject(i)
            val name = v.getString("name")
            val input = fromJson(v.get("input"))
            val canonical = SafetySnapshotV2.canonicalSnapshotJson(input)
            assertEquals("$name: canonical JSON", v.getString("canonical"), canonical)
            val digest = MessageDigest.getInstance("SHA-256")
                .digest(canonical.toByteArray(Charsets.UTF_8))
                .joinToString("") { "%02x".format(it) }
            assertEquals("$name: sha256", v.getString("sha256"), digest)
            if (input is List<*>) {
                assertEquals("$name: chunk digest", v.getString("sha256"), SafetySnapshotV2.snapshotChunkDigest(input))
            }
        }
    }

    @Test
    fun `every shared v2 manifest case reaches the same decision as the web reader`() = runBlocking {
        val cases = fixture.getJSONArray("cases")
        assertTrue(cases.length() > 0)
        for (i in 0 until cases.length()) {
            val c = cases.getJSONObject(i)
            val name = c.getString("name")
            @Suppress("UNCHECKED_CAST")
            val meta = fromJson(c.getJSONObject("meta")) as Map<String, Any?>
            @Suppress("UNCHECKED_CAST")
            val chunks = fromJson(c.getJSONObject("chunks")) as Map<String, Map<String, Any?>>
            val expect = c.getString("expect")
            when (expect) {
                "accept" -> {
                    val result = SafetySnapshotV2.readSnapshotV2(
                        meta = meta,
                        loadChunk = { docId -> chunks[docId] },
                        legacyOf = { emptyMap() },
                    )
                    val counts = c.getJSONObject("counts")
                    assertEquals("$name: categories", counts.getInt("categories"), result.categories.size)
                    assertEquals("$name: categoryBudgets", counts.getInt("categoryBudgets"), result.categoryBudgets?.size)
                    assertEquals("$name: recurringTemplates", counts.getInt("recurringTemplates"), result.recurringTemplates?.size)
                    assertEquals("$name: expenses", counts.getInt("expenses"), result.expenses.size)
                    assertEquals("$name: recurringReceipts", counts.getInt("recurringReceipts"), result.recurringReceipts.size)
                }
                "reject" -> {
                    val expectedPath = c.getString("path")
                    try {
                        SafetySnapshotV2.readSnapshotV2(
                            meta = meta,
                            loadChunk = { docId -> chunks[docId] },
                            legacyOf = { emptyMap() },
                        )
                        fail("$name: expected rejection at $expectedPath")
                    } catch (e: SafetySnapshot.InvalidSnapshotException) {
                        assertEquals("$name: error path", expectedPath, e.path)
                    }
                }
                else -> fail("unknown expect: $expect")
            }
        }
    }

    private fun fromJson(value: Any?): Any? = when (value) {
        null, JSONObject.NULL -> null
        is JSONObject -> buildMap<String, Any?> {
            val keys = value.keys()
            while (keys.hasNext()) {
                val key = keys.next()
                put(key, fromJson(value.get(key)))
            }
        }
        is JSONArray -> List(value.length()) { index -> fromJson(value.get(index)) }
        else -> value
    }
}
