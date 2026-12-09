package com.aus.ausgegeben.util

import com.aus.ausgegeben.data.entity.RecurringTemplate
import org.junit.Assert.assertEquals
import org.junit.Test

/** Same cases as web `upcomingRecurring.test.ts`, so both clients list the same bills. */
class UpcomingRecurringTest {
    private fun template(
        id: String = "6f1c2a10-5b7e-4c1d-9a2b-1d3e5f7a9b01",
        amount: Double = 10.0,
        transactionType: String = "expense",
        frequency: String = "monthly",
        startDate: String = "2026-12-01",
        endDate: String? = null,
        enabled: Boolean = true,
        nextIndex: Int = 0,
    ) = RecurringTemplate(
        id = id, amount = amount, categoryId = "cat", note = "", transactionType = transactionType,
        frequency = frequency, interval = 1, startDate = startDate, endDate = endDate, timeZone = "Europe/Berlin",
        enabled = enabled, nextIndex = nextIndex, nextDate = null, createdAt = 1L, updatedAt = 1L,
    )

    @Test
    fun countsEveryWeeklyOccurrenceInTheWindow() {
        val weekly = template(frequency = "weekly", amount = 12.5, startDate = "2026-12-10")
        val result = upcomingRecurringExpenses(listOf(weekly), "2026-12-08", "2027-01-07")
        assertEquals(listOf("2026-12-10", "2026-12-17", "2026-12-24", "2026-12-31", "2027-01-07"), result.items.map { it.date })
        assertEquals(5, result.count)
        assertEquals(62.5, result.total, 0.0)
    }

    @Test
    fun sumsInMinorUnits() {
        val daily = template(frequency = "daily", amount = 0.1, startDate = "2026-12-08")
        assertEquals(0.3, upcomingRecurringExpenses(listOf(daily), "2026-12-08", "2026-12-10").total, 0.0)
    }

    @Test
    fun startsAtTheCursorSkipsOverdueAndRespectsTheEndDate() {
        val t = template(frequency = "weekly", startDate = "2026-11-03", nextIndex = 4, endDate = "2026-12-15")
        // Index 4 = Dec 1 (overdue on Dec 8, left to catch-up); Dec 8 and Dec 15 are upcoming; the end date stops it.
        assertEquals(listOf("2026-12-08", "2026-12-15"), upcomingRecurringExpenses(listOf(t), "2026-12-08", "2027-01-07").items.map { it.date })
    }

    @Test
    fun ignoresPausedTemplatesIncomeAndTransfers() {
        val rows = listOf(
            template(enabled = false),
            template(id = "6f1c2a10-5b7e-4c1d-9a2b-1d3e5f7a9b02", transactionType = "income"),
            template(id = "6f1c2a10-5b7e-4c1d-9a2b-1d3e5f7a9b03", transactionType = "transfer"),
        )
        assertEquals(0, upcomingRecurringExpenses(rows, "2026-12-01", "2026-12-31").count)
    }

    @Test
    fun ordersSeveralTemplatesByDateAndClampsMonthEndAnchors() {
        val rent = template(amount = 950.0, startDate = "2027-01-31")
        val stream = template(id = "6f1c2a10-5b7e-4c1d-9a2b-1d3e5f7a9b04", amount = 17.99, startDate = "2027-01-15")
        val result = upcomingRecurringExpenses(listOf(rent, stream), "2027-01-10", "2027-02-28")
        assertEquals(
            listOf("2027-01-15:17.99", "2027-01-31:950.0", "2027-02-15:17.99", "2027-02-28:950.0"),
            result.items.map { "${it.date}:${it.amount}" },
        )
        assertEquals(1935.98, result.total, 0.0)
    }
}
