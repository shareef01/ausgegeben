package com.aus.ausgegeben.util

import com.aus.ausgegeben.data.entity.Category
import com.aus.ausgegeben.data.entity.Expense
import com.aus.ausgegeben.data.entity.RecurringTemplate
import java.io.File
import java.io.InputStream
import kotlin.math.roundToInt
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class BackupSizeParityTest {
    private val fixture = JSONObject(checkNotNull(javaClass.classLoader?.getResourceAsStream("backup-size-parity.json"))
        .bufferedReader().use { it.readText() })
    private val exchange = System.getenv("BACKUP_SIZE_PARITY_DIR")?.let(::File)

    @Test
    fun preservesFullArchivesAndEnforcesTheSameUtf8BoundaryAsWeb() {
        val limit = fixture.getLong("limitBytes")
        val counts = fixture.getJSONArray("recordCounts")
        val offsets = fixture.getJSONArray("byteOffsets")
        val cents = fixture.getInt("minorUnits")
        val note = fixture.getString("notePrefix")
        val fill = fixture.getString("noteFill")
        val categoryId = fixture.getString("categoryId")
        val templateId = fixture.getString("templateId")
        val occurrenceDate = fixture.getString("occurrenceDate")
        val receiptId = fixture.getString("occurrenceExpenseId")
        val date = 1_767_225_600_000L
        val amount = cents / 100.0
        val category = Category(categoryId, "Haushalt", "home", -1)
        val section = RecurringBackupSection(
            listOf(RecurringTemplate(templateId, amount, categoryId, note, "expense", "monthly", 1,
                occurrenceDate, null, "UTC", false, 1, "2026-02-01", date, date)),
            listOf(OccurrenceReceipt("${templateId}_$occurrenceDate", templateId, occurrenceDate, receiptId, date)),
        )
        val runtime = Runtime.getRuntime()
        fun usedHeap() = runtime.totalMemory() - runtime.freeMemory()
        fun serialize(expenses: List<Expense>) = BackupFormat.createBackupJson(
            BackupFormat.BackupPreferences(currency = "EUR", monthlyBudget = null, locale = "de"), listOf(category), expenses,
            "size-fixture", "2026-01-01T00:00:00.000Z", recurring = section,
        )
        assertEquals(limit, RestoreUtils.MAX_BACKUP_FILE_BYTES)

        for (i in 0 until counts.length()) {
            val count = counts.getInt(i)
            val base = List(count) { Expense("expense-$it", amount, date, categoryId, note) }
            val baseBytes = serialize(base).toByteArray(Charsets.UTF_8).size
            for (j in 0 until offsets.length()) {
                val offset = offsets.getInt(j)
                val target = limit.toInt() + offset
                val padding = target - baseBytes
                val fillBytes = fill.toByteArray(Charsets.UTF_8).size
                val rows = base.mapIndexed { index, row ->
                    val bytes = padding / count + if (index < padding % count) 1 else 0
                    row.copy(note = row.note + fill.repeat(bytes / fillBytes) + "a".repeat(bytes % fillBytes))
                }
                val before = usedHeap()
                val bytes = serialize(rows).toByteArray(Charsets.UTF_8)
                assertEquals(target, bytes.size)

                fun verify(input: InputStream) {
                    val result = input.use(RestoreUtils::readAndValidateStream)
                    if (offset > 0) {
                        assertEquals(RestoreUtils.ReadResult.FileTooLarge, result)
                    } else {
                        assertTrue(result is RestoreUtils.ReadResult.Success)
                        val restored = result as RestoreUtils.ReadResult.Success
                        assertEquals(count, restored.summary.expenseCount)
                        assertEquals(count * cents, restored.backup.expenses.sumOf { (it.amount * 100).roundToInt() })
                        assertTrue(restored.backup.expenses.withIndex().all { (index, row) ->
                            row.id == "expense-$index" && row.note.startsWith(note)
                        })
                        assertEquals(receiptId, restored.backup.recurring?.receipts?.single()?.expenseId)
                    }
                }

                verify(bytes.inputStream())
                exchange?.let { directory ->
                    println("Backup size Android count=$count offset=$offset bytes=${bytes.size} heapBefore=$before heapAfter=${usedHeap()}")
                    File(directory, "android-$count-$offset.json").writeBytes(bytes)
                    val peer = File(directory, "web-$count-$offset.json")
                    assertEquals(target.toLong(), peer.length())
                    verify(peer.inputStream())
                }
            }
        }
    }
}
