package com.aus.ausgegeben.util

import com.aus.ausgegeben.data.entity.Category
import com.aus.ausgegeben.data.entity.Expense
import com.aus.ausgegeben.data.entity.Recurrence
import com.aus.ausgegeben.data.entity.RecurringTemplate
import com.aus.ausgegeben.ui.isExpense
import com.aus.ausgegeben.ui.isIncome
import com.aus.ausgegeben.ui.isTransfer
import java.util.Calendar
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToLong

private const val SAFE_MONEY_MINOR = 9_007_199_254_740_991L

data class PeriodComparison(
    val hasPriorData: Boolean,
    val priorExpenses: Double,
    val priorIncome: Double,
    val expenseDelta: Double,
    val expensePercentageDelta: Double?,
    val incomeDelta: Double,
    val incomePercentageDelta: Double?,
    val netDelta: Double,
)

data class SpendingPace(
    val daysElapsed: Int,
    val daysInMonth: Int,
    val periodComplete: Boolean,
    val dailyAverage: Double,
    val projectedTotal: Double,
    val budget: Double?,
    val projectedOverBudget: Double?,
    /** Actual expense spending used for the projection (before future-dated rows). */
    val actualExpenses: Double = 0.0,
    val actualOverBudget: Boolean,
    /** Recurring bills counted once in an active month's projection (0 otherwise). */
    val fixedExpenses: Double = 0.0,
)

data class CategoryMover(
    val categoryId: String,
    val categoryName: String,
    val iconName: String,
    val colorInt: Int,
    val currentAmount: Double,
    val priorAmount: Double,
    val delta: Double,
    val percentageDelta: Double?,
)

data class AllTimeAverages(
    val monthsCount: Int,
    val averageMonthlyExpenses: Double,
    val averageMonthlyIncome: Double,
    val averageMonthlyNet: Double,
)

fun computePeriodComparison(
    currentExpenses: Double,
    currentIncome: Double,
    priorExpenses: Double,
    priorIncome: Double,
    hasPriorData: Boolean,
): PeriodComparison {
    if (!hasPriorData) {
        return PeriodComparison(
            hasPriorData = false,
            priorExpenses = 0.0,
            priorIncome = 0.0,
            expenseDelta = 0.0,
            expensePercentageDelta = null,
            incomeDelta = 0.0,
            incomePercentageDelta = null,
            netDelta = 0.0,
        )
    }

    val currentExpMinor = CurrencyUtils.toMinorUnits(currentExpenses)
    val priorExpMinor = CurrencyUtils.toMinorUnits(priorExpenses)
    val currentIncMinor = CurrencyUtils.toMinorUnits(currentIncome)
    val priorIncMinor = CurrencyUtils.toMinorUnits(priorIncome)

    val expenseDelta = CurrencyUtils.fromMinorUnits(currentExpMinor - priorExpMinor)
    val incomeDelta = CurrencyUtils.fromMinorUnits(currentIncMinor - priorIncMinor)
    val currentNetMinor = currentIncMinor - currentExpMinor
    val priorNetMinor = priorIncMinor - priorExpMinor
    val netDelta = CurrencyUtils.fromMinorUnits(currentNetMinor - priorNetMinor)

    val expensePercentageDelta = if (priorExpMinor > 0) {
        (((currentExpMinor - priorExpMinor).toDouble() / priorExpMinor.toDouble()) * 1000.0).roundToLong() / 10.0
    } else {
        null
    }

    val incomePercentageDelta = if (priorIncMinor > 0) {
        (((currentIncMinor - priorIncMinor).toDouble() / priorIncMinor.toDouble()) * 1000.0).roundToLong() / 10.0
    } else {
        null
    }

    return PeriodComparison(
        hasPriorData = true,
        priorExpenses = CurrencyUtils.fromMinorUnits(priorExpMinor),
        priorIncome = CurrencyUtils.fromMinorUnits(priorIncMinor),
        expenseDelta = expenseDelta,
        expensePercentageDelta = expensePercentageDelta,
        incomeDelta = incomeDelta,
        incomePercentageDelta = incomePercentageDelta,
        netDelta = netDelta,
    )
}

/** Local midnight at the start of tomorrow: rows dated at or after it have not happened yet. */
fun startOfTomorrowMillis(nowMillis: Long = System.currentTimeMillis()): Long =
    Calendar.getInstance().apply {
        timeInMillis = nowMillis
        set(Calendar.HOUR_OF_DAY, 0)
        set(Calendar.MINUTE, 0)
        set(Calendar.SECOND, 0)
        set(Calendar.MILLISECOND, 0)
        add(Calendar.DAY_OF_MONTH, 1)
    }.timeInMillis

/**
 * Rows that count toward a period's totals on [todayStartMillis]: while the period includes
 * today, rows dated after today are scheduled, not spent, and are left out. A period entirely in
 * the past or future counts everything, as Insights does. A null range is "all time", which
 * always includes today. Mirrors web `rowsCountedToDate`.
 *
 * The Record screen uses this for its summary card, budget bar and top category.
 */
fun rowsCountedToDate(
    expenses: List<Expense>,
    rangeMillis: Pair<Long, Long>?,
    todayStartMillis: Long,
): List<Expense> {
    val inProgress = rangeMillis == null ||
        (todayStartMillis >= rangeMillis.first && todayStartMillis < rangeMillis.second)
    if (!inProgress) return expenses
    val upcomingFrom = startOfTomorrowMillis(todayStartMillis)
    return expenses.filter { it.dateMillis < upcomingFrom }
}

/**
 * @param currentExpenses spending that has already happened (in an active month: dated today or earlier)
 * @param scheduledExpenses spending dated after today in an active month. People log rent or a
 *   bill before it is due; it is added to the projection once rather than extrapolated as daily
 *   spending, and ignored for past and future months. Mirrors web's computeSpendingPace.
 * @param fixedExpenses the part of [currentExpenses] that is a recurring bill ([isFixedCost]).
 *   In an active month it is counted once, and only the rest sets the daily average that is
 *   projected over the month: rent paid on the 1st no longer reads as rent every day.
 */
fun computeSpendingPace(
    currentExpenses: Double,
    rangeMillis: Pair<Long, Long>?,
    nowMillis: Long = System.currentTimeMillis(),
    monthlyBudget: Double? = null,
    scheduledExpenses: Double = 0.0,
    fixedExpenses: Double = 0.0,
): SpendingPace? {
    if (rangeMillis == null) return null
    val (start, end) = rangeMillis
    // Rounded, not truncated: a month containing a DST switch is 1h short or long, and
    // integer division turned March's 30d23h into 30 days (web uses Math.round).
    val daysInMonth = Math.round((end - start) / 86_400_000.0).toInt()
    if (daysInMonth <= 0) return null

    val daysElapsed: Int
    val dailyAverage: Double
    val projectedMinor: Long
    val currentExpMinor = CurrencyUtils.toMinorUnits(currentExpenses)
    if (!currentExpenses.isFinite() || currentExpMinor !in -SAFE_MONEY_MINOR..SAFE_MONEY_MINOR) return null
    // Never more than what was spent: the fixed part is a subset of currentExpenses.
    val fixedMinor = CurrencyUtils.toMinorUnits(fixedExpenses).coerceIn(0L, max(currentExpMinor, 0L))
    var countedFixedMinor = 0L

    when {
        nowMillis >= end -> {
            daysElapsed = daysInMonth
            dailyAverage = CurrencyUtils.fromMinorUnits((currentExpMinor.toDouble() / daysInMonth.toDouble()).roundToLong())
            projectedMinor = currentExpMinor
        }
        nowMillis < start -> {
            daysElapsed = 0
            dailyAverage = 0.0
            projectedMinor = 0L
        }
        else -> {
            val cal = Calendar.getInstance().apply { timeInMillis = nowMillis }
            val dayOfMonth = cal.get(Calendar.DAY_OF_MONTH)
            daysElapsed = min(max(dayOfMonth, 1), daysInMonth)
            val variableMinor = currentExpMinor - fixedMinor
            dailyAverage = CurrencyUtils.fromMinorUnits((variableMinor.toDouble() / daysElapsed).roundToLong())
            countedFixedMinor = fixedMinor
            // The quotient is integral. Scale its remainder separately, and round once at the final cent.
            val projectedVariableMinor = (variableMinor / daysElapsed) * daysInMonth +
                ((variableMinor % daysElapsed) * daysInMonth.toDouble() / daysElapsed).roundToLong()
            val scheduledMinor = CurrencyUtils.toMinorUnits(scheduledExpenses)
            if (!scheduledExpenses.isFinite() || scheduledMinor !in -SAFE_MONEY_MINOR..SAFE_MONEY_MINOR) return null
            projectedMinor = projectedVariableMinor + fixedMinor + max(0L, scheduledMinor)
        }
    }

    val projectedTotal = CurrencyUtils.fromMinorUnits(projectedMinor)
    if (projectedMinor !in -SAFE_MONEY_MINOR..SAFE_MONEY_MINOR ||
        CurrencyUtils.toMinorUnits(projectedTotal) != projectedMinor) return null
    val budget = monthlyBudget?.takeIf {
        it.isFinite() && it > 0 && CurrencyUtils.toMinorUnits(it) <= SAFE_MONEY_MINOR
    }
    val projectedOverBudget = if (budget != null) {
        val budgetMinor = CurrencyUtils.toMinorUnits(budget)
        if (projectedMinor > budgetMinor) {
            CurrencyUtils.fromMinorUnits(projectedMinor - budgetMinor)
        } else {
            null
        }
    } else {
        null
    }

    return SpendingPace(
        daysElapsed = daysElapsed,
        daysInMonth = daysInMonth,
        periodComplete = nowMillis >= end,
        dailyAverage = dailyAverage,
        projectedTotal = projectedTotal,
        budget = budget,
        projectedOverBudget = projectedOverBudget,
        actualExpenses = currentExpenses,
        actualOverBudget = budget != null && currentExpMinor > CurrencyUtils.toMinorUnits(budget),
        fixedExpenses = CurrencyUtils.fromMinorUnits(countedFixedMinor),
    )
}

/**
 * Whether [expense] is a recurring bill for the spending pace: an expense with the same
 * category and amount (to the cent) as an enabled monthly or yearly expense template.
 *
 * Rows a template generates always match it, and so does the same bill logged by hand
 * (rent entered before its template existed). Daily and weekly templates are left out on
 * purpose: they recur within the month, so extrapolating them is already right.
 * Mirrors web `isFixedCost`.
 */
fun isFixedCost(expense: Expense, templates: List<RecurringTemplate>): Boolean {
    if (!expense.isExpense()) return false
    val minor = CurrencyUtils.toMinorUnits(expense.amount)
    return templates.any { t ->
        t.enabled &&
            t.transactionType == "expense" &&
            (t.frequency == "monthly" || t.frequency == "yearly") &&
            t.categoryId == expense.categoryId &&
            CurrencyUtils.toMinorUnits(t.amount) == minor
    }
}

/** Upper bound per template: a monthly or yearly bill is due at most a few times in a month. */
private const val MAX_PENDING_PER_TEMPLATE = 31

/**
 * Recurring bills due from [nowMillis] to the end of the month that have not been recorded
 * yet, for the spending pace. Only enabled monthly and yearly expense templates count (the
 * same ones [isFixedCost] counts once); daily and weekly ones are already in the daily
 * average. "Today" and the dates are each template's local days. An occurrence belongs to
 * the month its generated row will land in: the row is stamped at the start of its day in
 * the template's zone ([Recurrence.millis]), so that instant is compared with the range.
 *
 * Bills are matched to the month's rows by category and amount, the way [isFixedCost]
 * matches them, and by count rather than by date: a bill paid by hand a few days before or
 * after its due date still covers it. For each category and amount, the month's
 * occurrences are those already generated (before the template's cursor, `nextIndex`),
 * those overdue (the next sync generates them) and those still due. Rows cover the
 * generated and overdue ones first; any rows left over cover bills still due, and only
 * the rest are added. [expenses] must be the month's rows.
 * Returns the total in currency units. Mirrors web `pendingRecurringBills`.
 */
fun pendingRecurringBills(
    templates: List<RecurringTemplate>,
    expenses: List<Expense>,
    nowMillis: Long,
    rangeStartMillis: Long,
    rangeEndMillis: Long,
): Double {
    class Bills(val amountMinor: Long) {
        var recordedOrOverdue = 0
        var due = 0
    }
    val byKey = LinkedHashMap<Pair<String, Long>, Bills>()
    for (t in templates) {
        if (!t.enabled || t.transactionType != "expense") continue
        if (t.frequency != "monthly" && t.frequency != "yearly") continue
        // A template with an unknown zone never passed validation; skip it rather than throw.
        val today = runCatching { Recurrence.localDate(nowMillis, t.timeZone) }.getOrNull() ?: continue
        val amountMinor = CurrencyUtils.toMinorUnits(t.amount)
        val bills = byKey.getOrPut(t.categoryId to amountMinor) { Bills(amountMinor) }
        // Generated this month: walk back from the cursor until the month starts.
        var index = t.nextIndex - 1
        var steps = 0
        while (index >= 0 && steps < MAX_PENDING_PER_TEMPLATE) {
            val date = Recurrence.date(t, index) ?: break
            val millis = Recurrence.millis(date, t.timeZone)
            if (millis < rangeStartMillis) break
            if (millis < rangeEndMillis) bills.recordedOrOverdue++
            index--
            steps++
        }
        // Not generated yet: overdue ones the next sync records, then the ones still due.
        for (next in t.nextIndex until t.nextIndex + MAX_PENDING_PER_TEMPLATE) {
            val date = Recurrence.date(t, next) ?: break
            val millis = Recurrence.millis(date, t.timeZone)
            if (millis >= rangeEndMillis) break
            if (millis < rangeStartMillis) continue
            if (date < today) bills.recordedOrOverdue++ else bills.due++
        }
    }
    val rows = HashMap<Pair<String, Long>, Int>()
    for (e in expenses) {
        if (!e.isExpense()) continue
        val key = e.categoryId to CurrencyUtils.toMinorUnits(e.amount)
        if (key in byKey) rows[key] = (rows[key] ?: 0) + 1
    }
    var totalMinor = 0L
    for ((key, bills) in byKey) {
        val paidEarly = ((rows[key] ?: 0) - bills.recordedOrOverdue).coerceIn(0, bills.due)
        totalMinor += (bills.due - paidEarly) * bills.amountMinor
    }
    return CurrencyUtils.fromMinorUnits(totalMinor)
}

fun computeCategoryMovers(
    currentExpensesMap: Map<String, Double>,
    priorExpensesMap: Map<String, Double>,
    categories: List<Category>,
    maxMovers: Int = 3,
): List<CategoryMover> {
    val categoryById = categories.associateBy { it.id }
    val allCategoryIds = currentExpensesMap.keys + priorExpensesMap.keys

    val movers = mutableListOf<CategoryMover>()

    for (catId in allCategoryIds) {
        val current = currentExpensesMap[catId] ?: 0.0
        val prior = priorExpensesMap[catId] ?: 0.0
        val currentMinor = CurrencyUtils.toMinorUnits(current)
        val priorMinor = CurrencyUtils.toMinorUnits(prior)
        val deltaMinor = currentMinor - priorMinor
        if (deltaMinor == 0L) continue

        val delta = CurrencyUtils.fromMinorUnits(deltaMinor)
        val percentageDelta = if (priorMinor > 0) {
            (((currentMinor - priorMinor).toDouble() / priorMinor.toDouble()) * 1000.0).roundToLong() / 10.0
        } else {
            null
        }

        val cat = categoryById[catId]
        movers.add(
            CategoryMover(
                categoryId = catId,
                categoryName = cat?.name ?: "?",
                iconName = cat?.iconName ?: "help",
                colorInt = cat?.colorInt ?: 0xff7eb0e8.toInt(),
                currentAmount = current,
                priorAmount = prior,
                delta = delta,
                percentageDelta = percentageDelta,
            )
        )
    }

    return movers
        .sortedByDescending { abs(it.delta) }
        .take(maxMovers)
}

fun computeAllTimeAverages(expenses: List<Expense>): AllTimeAverages? {
    val billable = expenses.filter { !it.isTransfer() }
    if (billable.isEmpty()) return null

    val months = mutableSetOf<Long>()
    var totalExpensesMinor = 0L
    var totalIncomeMinor = 0L

    for (e in billable) {
        val cal = Calendar.getInstance().apply {
            timeInMillis = e.dateMillis
            set(Calendar.DAY_OF_MONTH, 1)
            set(Calendar.HOUR_OF_DAY, 0)
            set(Calendar.MINUTE, 0)
            set(Calendar.SECOND, 0)
            set(Calendar.MILLISECOND, 0)
        }
        months.add(cal.timeInMillis)
        val minor = CurrencyUtils.toMinorUnits(e.amount)
        if (e.isExpense()) totalExpensesMinor += minor
        else if (e.isIncome()) totalIncomeMinor += minor
    }

    val monthsCount = max(months.size, 1)
    val avgExp = CurrencyUtils.fromMinorUnits((totalExpensesMinor.toDouble() / monthsCount.toDouble()).roundToLong())
    val avgInc = CurrencyUtils.fromMinorUnits((totalIncomeMinor.toDouble() / monthsCount.toDouble()).roundToLong())
    val avgNet = CurrencyUtils.fromMinorUnits(((totalIncomeMinor - totalExpensesMinor).toDouble() / monthsCount.toDouble()).roundToLong())

    return AllTimeAverages(
        monthsCount = monthsCount,
        averageMonthlyExpenses = avgExp,
        averageMonthlyIncome = avgInc,
        averageMonthlyNet = avgNet,
    )
}

/**
 * Which labels the Insights totals dock uses once future-dated rows are part of the value.
 *
 * The dock's totals cover every row in the selected period, so a future-dated row makes the
 * figure larger than money already moved. The expense total is only "anticipated" when a
 * future-dated expense is counted, but **net cash flow** is anticipated whenever either side
 * contributes one — future-dated income inflates it just as future-dated expense deflates it.
 * A future-income-only month therefore keeps a plain "Spent" total and an anticipated net.
 *
 * Mirrored in `web/src/utils/insightsTotals.ts`; both clients must answer identically.
 */
data class TotalsDisclosure(val expenseIsAnticipated: Boolean, val netIsAnticipated: Boolean)

fun totalsDisclosure(upcomingExpense: Double, upcomingIncome: Double): TotalsDisclosure {
    val futureExpense = CurrencyUtils.toMinorUnits(upcomingExpense) > 0L
    val futureIncome = CurrencyUtils.toMinorUnits(upcomingIncome) > 0L
    return TotalsDisclosure(expenseIsAnticipated = futureExpense, netIsAnticipated = futureExpense || futureIncome)
}
