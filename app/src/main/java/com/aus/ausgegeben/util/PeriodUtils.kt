package com.aus.ausgegeben.util

import com.aus.ausgegeben.data.entity.Expense
import com.aus.ausgegeben.ui.isExpense
import com.aus.ausgegeben.ui.isIncome
import com.aus.ausgegeben.ui.isTransfer
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale

enum class RecordListPeriod(val key: String, val label: String) {
    THIS_MONTH("this_month", "This month"),
    ALL_TIME("all_time", "All time");

    companion object {
        fun fromKey(key: String): RecordListPeriod = when (key) {
            "this_month" -> THIS_MONTH
            "all_time" -> ALL_TIME
            else -> THIS_MONTH
        }

        fun monthOptions(nowMillis: Long = System.currentTimeMillis()): List<Pair<String, String>> {
            val cal = Calendar.getInstance().apply {
                timeInMillis = nowMillis
                set(Calendar.DAY_OF_MONTH, 1)
                set(Calendar.HOUR_OF_DAY, 0)
                set(Calendar.MINUTE, 0)
                set(Calendar.SECOND, 0)
                set(Calendar.MILLISECOND, 0)
            }
            val fmt = SimpleDateFormat("MMMM yyyy", Locale.getDefault())
            val months = mutableListOf<Pair<String, String>>()
            for (i in 0 until 12) {
                val year = cal.get(Calendar.YEAR)
                val month = cal.get(Calendar.MONTH)
                val key = monthStorageKey(year, month)
                val label = fmt.format(cal.time)
                months.add(key to label)
                cal.add(Calendar.MONTH, -1)
            }
            return months
        }
    }
}

/** Compute date range for a record list period (supports month keys). */
fun recordListDateRangeMillis(key: String, nowMillis: Long = System.currentTimeMillis()): Pair<Long, Long>? {
    return when (key) {
        "this_month" -> {
            val cal = Calendar.getInstance().apply { timeInMillis = nowMillis }
            monthRange(cal.get(Calendar.YEAR), cal.get(Calendar.MONTH))
        }
        "all_time" -> null
        else -> analyticsMonthRangeFromStorageKey(key)
    }
}

enum class AnalyticsPeriod(val label: String, val storageKey: String) {
    THIS_MONTH("This month", "this_month"),
    LAST_MONTH("Last month", "last_month"),
    ALL_TIME("All time", "all_time");

    companion object {
        fun fromStorageKey(key: String?): AnalyticsPeriod =
            entries.find { it.storageKey == key } ?: THIS_MONTH
    }
}

data class AnalyticsPeriodOption(
    val label: String,
    val storageKey: String,
    val rangeMillis: Pair<Long, Long>?
)

/** Inclusive start, exclusive end in local time. Null range = no filtering. */
fun AnalyticsPeriod.dateRangeMillis(nowMillis: Long = System.currentTimeMillis()): Pair<Long, Long>? {
    val cal = Calendar.getInstance().apply { timeInMillis = nowMillis }
    return when (this) {
        AnalyticsPeriod.THIS_MONTH -> monthRange(cal.get(Calendar.YEAR), cal.get(Calendar.MONTH))
        AnalyticsPeriod.LAST_MONTH -> {
            cal.add(Calendar.MONTH, -1)
            monthRange(cal.get(Calendar.YEAR), cal.get(Calendar.MONTH))
        }
        AnalyticsPeriod.ALL_TIME -> null
    }
}

fun analyticsPeriodOptions(
    nowMillis: Long = System.currentTimeMillis(),
    monthsBack: Int = 14
): List<AnalyticsPeriodOption> {
    val cal = Calendar.getInstance().apply {
        timeInMillis = nowMillis
        set(Calendar.DAY_OF_MONTH, 1)
        set(Calendar.HOUR_OF_DAY, 0)
        set(Calendar.MINUTE, 0)
        set(Calendar.SECOND, 0)
        set(Calendar.MILLISECOND, 0)
    }
    return buildList {
        add(
            AnalyticsPeriodOption(
                label = "All time",
                storageKey = AnalyticsPeriod.ALL_TIME.storageKey,
                rangeMillis = null
            )
        )
        repeat(monthsBack.coerceAtLeast(1)) {
            val year = cal.get(Calendar.YEAR)
            val month = cal.get(Calendar.MONTH)
            val range = monthRange(year, month)
            add(
                AnalyticsPeriodOption(
                    label = monthTitle(range.first),
                    storageKey = monthStorageKey(year, month),
                    rangeMillis = range
                )
            )
            cal.add(Calendar.MONTH, -1)
        }
    }
}

fun analyticsPeriodOptionFromStorage(
    key: String?,
    nowMillis: Long = System.currentTimeMillis()
): AnalyticsPeriodOption {
    val normalized = key ?: AnalyticsPeriod.THIS_MONTH.storageKey
    analyticsMonthRangeFromStorageKey(normalized)?.let { range ->
        return AnalyticsPeriodOption(
            label = monthTitle(range.first),
            storageKey = normalized,
            rangeMillis = range
        )
    }
    val legacy = AnalyticsPeriod.fromStorageKey(normalized)
    val range = legacy.dateRangeMillis(nowMillis)
    val storageKey = if (legacy == AnalyticsPeriod.ALL_TIME || range == null) {
        legacy.storageKey
    } else {
        val cal = Calendar.getInstance().apply { timeInMillis = range.first }
        monthStorageKey(cal.get(Calendar.YEAR), cal.get(Calendar.MONTH))
    }
    return AnalyticsPeriodOption(
        label = legacy.displayTitle(nowMillis),
        storageKey = storageKey,
        rangeMillis = range
    )
}

fun analyticsDateRangeMillis(
    storageKey: String,
    nowMillis: Long = System.currentTimeMillis()
): Pair<Long, Long>? {
    if (storageKey == AnalyticsPeriod.ALL_TIME.storageKey) return null
    return analyticsPeriodOptionFromStorage(storageKey, nowMillis).rangeMillis
}

fun previousPeriodRange(
    storageKey: String,
    nowMillis: Long = System.currentTimeMillis()
): Pair<String, Pair<Long, Long>>? {
    val (year, month) = selectedMonth(storageKey, nowMillis) ?: return null
    val (priorYear, priorMonth) = if (month == 1) {
        (year - 1) to 12
    } else {
        year to (month - 1)
    }
    val priorKey = monthStorageKey(priorYear, priorMonth - 1)
    val priorRange = monthRange(priorYear, priorMonth - 1)
    // A month still in progress is compared with the same days of the prior month
    // (1–7 Nov vs 1–7 Oct), not the whole prior month — otherwise every early-month
    // view reports a large drop in spending that hasn't happened. Mirrors web
    // previousPeriodRange in periodUtils.ts.
    if (!isComparisonToDate(storageKey, nowMillis)) return priorKey to priorRange
    val today = Calendar.getInstance().apply { timeInMillis = nowMillis }
    val sameDayEnd = Calendar.getInstance().apply {
        set(priorYear, priorMonth - 1, 1, 0, 0, 0)
        set(Calendar.MILLISECOND, 0)
        add(Calendar.DAY_OF_MONTH, today.get(Calendar.DAY_OF_MONTH))
    }.timeInMillis
    return priorKey to (priorRange.first to minOf(sameDayEnd, priorRange.second))
}

/** True when [storageKey] is the month containing [nowMillis], so its comparison runs to date. */
fun isComparisonToDate(
    storageKey: String,
    nowMillis: Long = System.currentTimeMillis()
): Boolean {
    val (year, month) = selectedMonth(storageKey, nowMillis) ?: return false
    val today = Calendar.getInstance().apply { timeInMillis = nowMillis }
    return today.get(Calendar.YEAR) == year && today.get(Calendar.MONTH) == month - 1
}

/** The (year, 1-based month) a month-scoped [storageKey] selects, or null for all time / invalid keys. */
private fun selectedMonth(storageKey: String, nowMillis: Long): Pair<Int, Int>? {
    if (storageKey == AnalyticsPeriod.ALL_TIME.storageKey) return null
    val key = when (storageKey) {
        AnalyticsPeriod.THIS_MONTH.storageKey -> {
            val cal = Calendar.getInstance().apply { timeInMillis = nowMillis }
            monthStorageKey(cal.get(Calendar.YEAR), cal.get(Calendar.MONTH))
        }
        AnalyticsPeriod.LAST_MONTH.storageKey -> {
            val cal = Calendar.getInstance().apply {
                timeInMillis = nowMillis
                add(Calendar.MONTH, -1)
            }
            monthStorageKey(cal.get(Calendar.YEAR), cal.get(Calendar.MONTH))
        }
        else -> storageKey
    }
    if (!key.startsWith("month:")) return null
    val parts = key.removePrefix("month:").split("-")
    val year = parts.getOrNull(0)?.toIntOrNull() ?: return null
    val month = parts.getOrNull(1)?.toIntOrNull() ?: return null
    if (month < 1 || month > 12) return null
    return year to month
}

fun AnalyticsPeriod.displayTitle(nowMillis: Long = System.currentTimeMillis()): String = when (this) {
    AnalyticsPeriod.THIS_MONTH -> monthTitle(nowMillis)
    AnalyticsPeriod.LAST_MONTH -> {
        val cal = Calendar.getInstance().apply { timeInMillis = nowMillis }
        cal.add(Calendar.MONTH, -1)
        monthTitle(cal.timeInMillis)
    }
    AnalyticsPeriod.ALL_TIME -> "All time"
}

internal fun monthRange(year: Int, month: Int): Pair<Long, Long> {
    val start = Calendar.getInstance().apply {
        set(year, month, 1, 0, 0, 0)
        set(Calendar.MILLISECOND, 0)
    }
    val end = Calendar.getInstance().apply {
        set(year, month, 1, 0, 0, 0)
        set(Calendar.MILLISECOND, 0)
        add(Calendar.MONTH, 1)
    }
    return start.timeInMillis to end.timeInMillis
}

internal fun monthStorageKey(year: Int, zeroBasedMonth: Int): String =
    "month:%04d-%02d".format(Locale.US, year, zeroBasedMonth + 1)

internal fun analyticsMonthRangeFromStorageKey(key: String): Pair<Long, Long>? {
    if (!key.startsWith("month:")) return null
    val parts = key.removePrefix("month:").split("-")
    val year = parts.getOrNull(0)?.toIntOrNull() ?: return null
    val month = parts.getOrNull(1)?.toIntOrNull()?.minus(1) ?: return null
    if (month !in 0..11) return null
    return monthRange(year, month)
}

private fun monthTitle(millis: Long): String {
    val fmt = SimpleDateFormat("MMMM yyyy", Locale.getDefault())
    return fmt.format(Date(millis))
}

fun List<Expense>.filterByPeriod(period: AnalyticsPeriod, nowMillis: Long = System.currentTimeMillis()): List<Expense> {
    val range = period.dateRangeMillis(nowMillis) ?: return this
    val (start, end) = range
    return filter { it.dateMillis in start until end }
}

data class SpendingInsights(
    val daysLoggedThisWeek: Int = 0,
    val monthExpenseTotal: Double = 0.0,
    val monthIncomeTotal: Double = 0.0,
    val topExpenseCategoryName: String? = null,
    val topExpenseCategoryAmount: Double = 0.0
)

fun recentWeekRangeMillis(nowMillis: Long = System.currentTimeMillis()): Pair<Long, Long> {
    val weekStart = Calendar.getInstance().apply {
        timeInMillis = nowMillis
        add(Calendar.DAY_OF_YEAR, -6)
        set(Calendar.HOUR_OF_DAY, 0)
        set(Calendar.MINUTE, 0)
        set(Calendar.SECOND, 0)
        set(Calendar.MILLISECOND, 0)
    }.timeInMillis
    return weekStart to nowMillis + 1
}

fun computeSpendingInsights(
    monthExpenses: List<Expense>,
    weekExpenses: List<Expense>,
    categoryNames: Map<String, String>,
): SpendingInsights {
    val daysLogged = weekExpenses
        .map { localDayStartMillis(it.dateMillis) }
        .distinct()
        .size

    val billable = monthExpenses.filter { !it.isTransfer() }
    val monthExpenseTotal = billable.asSequence().filter { it.isExpense() }.map { it.amount }.sumMoney()
    val monthIncomeTotal = billable.asSequence().filter { it.isIncome() }.map { it.amount }.sumMoney()

    val topCategory = billable
        .filter { it.isExpense() }
        .groupBy { it.categoryId }
        .mapValues { (_, items) -> items.map { it.amount }.sumMoney() }
        .maxByOrNull { it.value }

    return SpendingInsights(
        daysLoggedThisWeek = daysLogged,
        monthExpenseTotal = monthExpenseTotal,
        monthIncomeTotal = monthIncomeTotal,
        topExpenseCategoryName = topCategory?.key?.let { categoryNames[it] },
        topExpenseCategoryAmount = topCategory?.value ?: 0.0
    )
}

/** Income/expense totals keyed by local day start (millis) — locale-independent. */
fun computeDayTotals(
    expenses: List<Expense>,
): Map<Long, Pair<Double, Double>> {
    val dayTotalsMinor = mutableMapOf<Long, Pair<Long, Long>>()

    for (expense in expenses) {
        if (expense.isTransfer()) continue
        val dayStart = localDayStartMillis(expense.dateMillis)
        val current = dayTotalsMinor.getOrDefault(dayStart, 0L to 0L)
        val minor = CurrencyUtils.toMinorUnits(expense.amount)

        val next = if (expense.isIncome()) {
            (current.first + minor) to current.second
        } else {
            current.first to (current.second + minor)
        }
        dayTotalsMinor[dayStart] = next
    }

    return dayTotalsMinor.mapValues { (_, totals) ->
        CurrencyUtils.fromMinorUnits(totals.first) to CurrencyUtils.fromMinorUnits(totals.second)
    }
}
