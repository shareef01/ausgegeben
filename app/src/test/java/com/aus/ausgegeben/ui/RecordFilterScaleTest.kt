package com.aus.ausgegeben.ui

import com.aus.ausgegeben.data.entity.Expense
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class RecordFilterScaleTest {
    @Test
    fun recordFiltersReconcileAtCommonLedgerSizes() {
        val categories = (0..15).associate { "cat-$it" to if (it % 3 == 0) "Market and Dining $it" else "Other $it" }
        for (size in listOf(100, 1_000, 5_000, 30_000)) {
            val rows = List(size) { i ->
                Expense(
                    id = "synthetic-$i",
                    amount = (100 + i * 17 % 10_000) / 100.0,
                    dateMillis = 1_767_222_000_000L - i * 1000L,
                    categoryId = "cat-${i % 16}",
                    note = if (i % 7 == 0) "Market purchase" else "Synthetic entry",
                    transactionType = if (i % 5 == 0) "income" else "expense",
                )
            }
            val filter = CompositeRecordFilter(minInput = "3", maxInput = "70", sort = RecordSort.AMOUNT_DESC)
            val wanted = rows.filterIndexed { i, _ ->
                i % 5 != 0 && (i % 7 == 0 || i % 16 % 3 == 0) && (100 + i * 17 % 10_000) in 300..7000
            }.sortedWith(compareByDescending<Expense> { it.amount }.thenByDescending { it.dateMillis }.thenBy { it.id })
            fun query() = filterRecords(rows, "MaRkEt", TransactionTypeFilter.EXPENSE, filter, categories)
            fun period() = filterRecords(rows, "", TransactionTypeFilter.ALL, CompositeRecordFilter(), categories)
            assertEquals(wanted, query())
            assertEquals(rows, period())
            if (System.getenv("ROUND5_PROFILE") == "1") {
                fun report(label: String, run: () -> List<Expense>) {
                    repeat(25) { run() }
                    var rowsSeen = 0
                    val samples = List(25) {
                        val begin = System.nanoTime()
                        repeat(12) { rowsSeen += run().size }
                        (System.nanoTime() - begin) / 12_000_000.0
                    }
                    assertTrue(rowsSeen > 0)
                    println("Record $label rows=$size median_ms=${samples.sorted()[12]} calls=300")
                }
                report("search-and-sort", ::query)
                report("default-date-order", ::period)
            }
        }
    }
}
