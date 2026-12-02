package com.aus.ausgegeben.util

import com.aus.ausgegeben.data.entity.Expense
import com.aus.ausgegeben.ui.isExpense
import com.aus.ausgegeben.ui.isIncome
import com.aus.ausgegeben.ui.isTransfer
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale

data class WealthTrendPoint(
    val bucketStartMillis: Long,
    val label: String,
    val periodNet: Double,
    val cumulativeNet: Double
)

data class CashFlowPoint(
    val bucketStartMillis: Long,
    val label: String,
    val income: Double,
    val expense: Double
)

fun List<Expense>.computeCashFlowTrend(
    periodStorageKey: String,
    nowMillis: Long = System.currentTimeMillis()
): List<CashFlowPoint> {
    val range = analyticsDateRangeMillis(periodStorageKey, nowMillis)
    val scoped = range?.let { (start, end) ->
        filter { it.dateMillis in start until end }
    } ?: this
    val billable = scoped.filter { !it.isTransfer() }
    if (billable.isEmpty()) return emptyList()

    val locale = Locale.getDefault()
    val dayLabel = SimpleDateFormat("d", locale)
    val monthLabel = SimpleDateFormat("MMM yy", locale)

    val buckets: List<Pair<Long, String>> = if (range == null) {
        billable
            .groupBy { monthBucketStart(it.dateMillis) }
            .keys
            .sorted()
            .map { start -> start to monthLabel.format(Date(start)) }
    } else {
        val (rangeStart, rangeEnd) = range
        buildList {
            val cursorCal = Calendar.getInstance().apply { timeInMillis = localDayStartMillis(rangeStart) }
            val end = localDayStartMillis(rangeEnd - 1)
            while (cursorCal.timeInMillis <= end) {
                val cursor = cursorCal.timeInMillis
                add(cursor to dayLabel.format(Date(cursor)))
                cursorCal.add(Calendar.DAY_OF_MONTH, 1)
            }
        }
    }

    val itemsByBucket = if (range == null) {
        billable.groupBy { monthBucketStart(it.dateMillis) }
    } else {
        billable.groupBy { localDayStartMillis(it.dateMillis) }
    }

    return buckets.map { (start, label) ->
        val items = itemsByBucket[start].orEmpty()
        CashFlowPoint(
            bucketStartMillis = start,
            label = label,
            income = items.asSequence().filter { it.isIncome() }.map { it.amount }.sumMoney(),
            expense = items.asSequence().filter { it.isExpense() }.map { it.amount }.sumMoney()
        )
    }
}

fun List<Expense>.computeWealthTrend(
    period: AnalyticsPeriod,
    nowMillis: Long = System.currentTimeMillis()
): List<WealthTrendPoint> {
    val scoped = filterByPeriod(period, nowMillis)
    val billable = scoped.filter { !it.isTransfer() }
    if (billable.isEmpty()) return emptyList()

    val locale = Locale.getDefault()
    val dayLabel = SimpleDateFormat("d", locale)
    val monthDayLabel = SimpleDateFormat("d MMM", locale)
    val monthLabel = SimpleDateFormat("MMM yy", locale)

    val buckets: List<Pair<Long, String>> = when (period) {
        AnalyticsPeriod.ALL_TIME -> {
            billable
                .groupBy { monthBucketStart(it.dateMillis) }
                .keys
                .sorted()
                .map { start -> start to monthLabel.format(Date(start)) }
        }
        else -> {
            val range = period.dateRangeMillis(nowMillis) ?: return emptyList()
            val (rangeStart, rangeEnd) = range
            buildList {
                val cursorCal = Calendar.getInstance().apply { timeInMillis = localDayStartMillis(rangeStart) }
                val end = localDayStartMillis(rangeEnd - 1)
                while (cursorCal.timeInMillis <= end) {
                    val cursor = cursorCal.timeInMillis
                    val label = if (period == AnalyticsPeriod.THIS_MONTH || period == AnalyticsPeriod.LAST_MONTH) {
                        dayLabel.format(Date(cursor))
                    } else {
                        monthDayLabel.format(Date(cursor))
                    }
                    add(cursor to label)
                    cursorCal.add(Calendar.DAY_OF_MONTH, 1)
                }
            }
        }
    }

    if (buckets.isEmpty()) return emptyList()

    val netMinorByBucket = when (period) {
        AnalyticsPeriod.ALL_TIME -> billable.groupBy { monthBucketStart(it.dateMillis) }
            .mapValues { (_, items) -> items.netTotalMinor() }
        else -> billable.groupBy { localDayStartMillis(it.dateMillis) }
            .mapValues { (_, items) -> items.netTotalMinor() }
    }

    var cumulativeMinor = 0L
    return buckets.map { (start, label) ->
        val deltaMinor = netMinorByBucket[start] ?: 0L
        cumulativeMinor += deltaMinor
        WealthTrendPoint(
            bucketStartMillis = start,
            label = label,
            periodNet = CurrencyUtils.fromMinorUnits(deltaMinor),
            cumulativeNet = CurrencyUtils.fromMinorUnits(cumulativeMinor)
        )
    }
}

private fun List<Expense>.netTotalMinor(): Long {
    val incomeMinor = asSequence().filter { it.isIncome() }.fold(0L) { acc, e -> acc + CurrencyUtils.toMinorUnits(e.amount) }
    val expenseMinor = asSequence().filter { it.isExpense() }.fold(0L) { acc, e -> acc + CurrencyUtils.toMinorUnits(e.amount) }
    return incomeMinor - expenseMinor
}

private fun monthBucketStart(millis: Long): Long {
    val cal = Calendar.getInstance().apply {
        timeInMillis = millis
        set(Calendar.DAY_OF_MONTH, 1)
        set(Calendar.HOUR_OF_DAY, 0)
        set(Calendar.MINUTE, 0)
        set(Calendar.SECOND, 0)
        set(Calendar.MILLISECOND, 0)
    }
    return cal.timeInMillis
}
