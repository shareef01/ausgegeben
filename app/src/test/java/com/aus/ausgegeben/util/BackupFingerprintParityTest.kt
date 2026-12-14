package com.aus.ausgegeben.util

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Android half of the backup-fingerprint cross-platform parity contract (PE-15).
 *
 * Reads `testdata/backup-fingerprint-parity.json` — the *same file* read by Web's
 * `backupFingerprint.parity.test.ts` — and parses each backup through
 * `BackupFormat.parseBackupJson` before computing `ReplacePlanner.computeBackupFingerprint`
 * so both clients agree byte-for-byte on backup identity regardless of omitted optional
 * preferences or mixed-case IDs.
 */
class BackupFingerprintParityTest {

    private val fixture: JSONObject = JSONObject(
        checkNotNull(javaClass.classLoader!!.getResourceAsStream("backup-fingerprint-parity.json"))
            .bufferedReader()
            .use { it.readText() },
    )

    @Test
    fun `every shared backup produces the exact same fingerprint as Web`() {
        val cases = fixture.getJSONArray("cases")
        assertTrue("fixture has no cases", cases.length() > 0)
        for (i in 0 until cases.length()) {
            val c = cases.getJSONObject(i)
            val name = c.getString("name")
            val json = c.getJSONObject("backup").toString()
            val validation = BackupFormat.validateBackupJson(json)
            assertTrue("$name: invalid backup: ${validation.errors}", validation.valid)
            val parsed = checkNotNull(BackupFormat.parseBackup(json)) { "$name: parseBackup returned null" }
            val actual = ReplacePlanner.computeBackupFingerprint(parsed)
            assertEquals("$name: fingerprint mismatch", c.getString("expectedFingerprint"), actual)
        }
    }
}
