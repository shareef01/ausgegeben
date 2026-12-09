package com.aus.ausgegeben.util

import com.aus.ausgegeben.data.entity.Recurrence
import com.aus.ausgegeben.data.entity.RecurringTemplate

/** One scheduled expense occurrence that has not been recorded yet. */
data class UpcomingOccurrence(
    /** `${templateId}_${date}`: unique per scheduled occurrence. */
    val key: String,
    val templateId: String,
    val date: String,
    val amount: Double,
    val categoryId: String,
    val note: String,
)

data class UpcomingBills(val items: List<UpcomingOccurrence>, val count: Int, val total: Double)

/** Upper bound per template, so a daily template over a long window stays cheap. */
private const val MAX_PER_TEMPLATE = 62

/**
 * Scheduled expense occurrences dated from [fromIso] to [toIso] (inclusive), in date order.
 *
 * Every occurrence in the window counts, not only each template's next date: a weekly bill is
 * due four or five times in 30 days. Dates come from the same anchored arithmetic the
 * materializer uses ([Recurrence.date]), starting at the template's cursor (`nextIndex`), so
 * nothing already recorded is counted again; overdue dates are left to catch-up.
 * Mirrors web `upcomingRecurringExpenses`.
 */
fun upcomingRecurringExpenses(templates: List<RecurringTemplate>, fromIso: String, toIso: String): UpcomingBills {
    val items = mutableListOf<UpcomingOccurrence>()
    for (t in templates) {
        if (!t.enabled || t.transactionType != "expense") continue
        for (index in t.nextIndex until t.nextIndex + MAX_PER_TEMPLATE) {
            val date = runCatching { Recurrence.date(t, index) }.getOrNull() ?: break
            if (date > toIso) break
            if (date < fromIso) continue // overdue: catch-up records it, it is not "upcoming"
            items += UpcomingOccurrence("${t.id}_$date", t.id, date, t.amount, t.categoryId, t.note)
        }
    }
    items.sortWith(compareBy<UpcomingOccurrence> { it.date }.thenBy { it.templateId })
    val totalMinor = items.sumOf { CurrencyUtils.toMinorUnits(it.amount) }
    return UpcomingBills(items, items.size, CurrencyUtils.fromMinorUnits(totalMinor))
}
