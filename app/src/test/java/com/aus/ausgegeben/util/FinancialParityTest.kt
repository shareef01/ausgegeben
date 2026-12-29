package com.aus.ausgegeben.util

import com.aus.ausgegeben.data.entity.Category
import com.aus.ausgegeben.data.entity.CategoryBudget
import com.aus.ausgegeben.data.entity.Expense
import com.aus.ausgegeben.data.entity.RecurringTemplate
import com.aus.ausgegeben.data.entity.budgetAllocation
import com.aus.ausgegeben.data.entity.categoryBudgetProgress
import com.aus.ausgegeben.ui.buildInsightsState
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/**
 * Cross-platform financial parity. Loads testdata/financial-parity.json — the same file the
 * web suite reads in web/src/utils/financialParity.test.ts — and runs the Android production
 * functions over it.
 *
 * Every expected value in the fixture was derived by hand from the documented rules in
 * docs/maintenance.md, not captured from either client, so a match on both sides is evidence
 * that both implement the rule rather than that they agree with each other.
 *
 * The zone is pinned because day/month bucketing and DST month length are local-calendar
 * questions; the web test pins Europe/Berlin too.
 */
class FinancialParityTest {

    private val fixture: JSONObject by lazy {
        val stream = checkNotNull(javaClass.classLoader!!.getResourceAsStream("financial-parity.json")) {
            "testdata/financial-parity.json must be on the unit-test classpath"
        }
        JSONObject(stream.bufferedReader().readText())
    }
    private val expected: JSONObject get() = fixture.getJSONObject("expected")

    /** F-05: shared actual/upcoming budget cases; reuses this file's categories and budgets. */
    private val budgetSpendFixture: JSONObject by lazy {
        val stream = checkNotNull(javaClass.classLoader!!.getResourceAsStream("budget-spend-parity.json")) {
            "testdata/budget-spend-parity.json must be on the unit-test classpath"
        }
        JSONObject(stream.bufferedReader().readText())
    }

    private lateinit var originalZone: TimeZone

    @Before
    fun pinTimeZone() {
        originalZone = TimeZone.getDefault()
        TimeZone.setDefault(TimeZone.getTimeZone(fixture.getString("timeZone")))
    }

    @After
    fun restoreTimeZone() {
        TimeZone.setDefault(originalZone)
    }

    // ---- fixture mapping ---------------------------------------------------------

    private val categories: List<Category> by lazy {
        fixture.getJSONArray("categories").collect { o ->
            Category(
                id = o.getString("id"),
                name = o.getString("name"),
                iconName = o.getString("iconName"),
                colorInt = o.getInt("colorInt"),
                transactionType = o.getString("transactionType"),
                sortOrder = o.optInt("sortOrder", 0),
                migrationState = o.optString("migrationState", "").ifEmpty { null },
                pendingTransactionType = o.optString("pendingTransactionType", "").ifEmpty { null },
            )
        }
    }

    private val allExpenses: List<Expense> by lazy {
        fixture.getJSONArray("expenses").collect { o ->
            Expense(
                id = o.getString("id"),
                amount = o.getDouble("amount"),
                dateMillis = o.getLong("dateMillis"),
                categoryId = o.getString("categoryId"),
                note = o.getString("note"),
                transactionType = o.getString("transactionType"),
                deleted = o.optBoolean("deleted", false),
            )
        }
    }

    /** The repository contract: soft-deleted rows never reach an aggregate. */
    private val liveExpenses: List<Expense> by lazy { allExpenses.filter { !it.deleted } }

    private val budgets: List<CategoryBudget> by lazy {
        fixture.getJSONArray("budgets").collect { o ->
            CategoryBudget(
                categoryId = o.getString("categoryId"),
                monthlyLimit = o.getDouble("monthlyLimit"),
                warningThresholdPercent = o.getInt("warningThresholdPercent"),
                updatedAt = o.getLong("updatedAt"),
            )
        }
    }

    private fun <T> JSONArray.collect(block: (JSONObject) -> T): List<T> =
        (0 until length()).map { block(getJSONObject(it)) }

    private fun JSONArray.strings(): List<String> = (0 until length()).map { getString(it) }

    private fun JSONObject.moneyMap(): Map<String, Double> = keys().asSequence().associateWith { getDouble(it) }

    private fun categoryTotals(state: com.aus.ausgegeben.ui.InsightsUiState) =
        state.expensesByCategory.entries.associate { it.key.id to it.value }

    private fun assertMoney(expectedValue: Double, actual: Double, label: String) {
        assertEquals(label, expectedValue, actual, 0.0)
    }

    // ---- tests -------------------------------------------------------------------

    @Test
    fun totalsMatchTheDocumentedRules() {
        val totals = expected.getJSONObject("totals")
        // all_time keeps every live row; transfers are counted separately and never enter net.
        val state = buildInsightsState(
            fixture.getString("currency"), categories, liveExpenses, AnalyticsPeriod.ALL_TIME.storageKey, truncated = false,
        )
        assertMoney(totals.getDouble("totalExpenses"), state.totalExpenses, "totalExpenses")
        assertMoney(totals.getDouble("totalIncome"), state.totalIncome, "totalIncome")
        assertMoney(totals.getDouble("totalTransfers"), state.totalTransfers, "totalTransfers")
        assertMoney(totals.getDouble("net"), CurrencyUtils.fromMinorUnits(
            CurrencyUtils.toMinorUnits(state.totalIncome) - CurrencyUtils.toMinorUnits(state.totalExpenses),
        ), "net")
    }

    @Test
    fun categoryTotalsKeepTheOrphanedCategoryRow() {
        val state = buildInsightsState(
            fixture.getString("currency"), categories, liveExpenses, AnalyticsPeriod.ALL_TIME.storageKey, truncated = false,
        )
        assertEquals(expected.getJSONObject("expenseByCategory").moneyMap(), categoryTotals(state))
        assertEquals(
            expected.getJSONObject("incomeByCategory").moneyMap(),
            state.incomeByCategory.entries.associate { it.key.id to it.value },
        )
        assertEquals(
            expected.getJSONObject("transfersByCategory").moneyMap(),
            state.transfersByCategory.entries.associate { it.key.id to it.value },
        )
    }

    @Test
    fun dayTotalsFollowTheLocalCalendar() {
        val dayFormat = SimpleDateFormat("yyyy-MM-dd", Locale.US)
        val actual = computeDayTotals(liveExpenses).entries.associate { (dayStart, pair) ->
            dayFormat.format(Date(dayStart)) to pair
        }
        val wanted = expected.getJSONObject("dayTotals")
        for (day in wanted.keys()) {
            val value = wanted.getJSONObject(day)
            val pair = actual[day]
            assertNotNull("day $day", pair)
            assertMoney(value.getDouble("income"), pair!!.first, "$day income")
            assertMoney(value.getDouble("expense"), pair.second, "$day expense")
        }
        // Both clients omit a day whose only rows are transfers: transfers carry no daily
        // total. The fixture still names that day so the parity stays pinned.
        assertFalse(
            "transfer-only day must not produce a totals entry",
            actual.containsKey(expected.getString("dayTotalsTransferOnlyDay")),
        )
        assertEquals(wanted.length(), actual.size)

        // Same-day 0.10 + 0.20 must produce exact 0.30 (AUS-A06)
        val exact = expected.getJSONObject("dayTotalsExactCentSum")
        val exactDateMillis = exact.getLong("dateMillis")
        val exactAmounts = exact.getJSONArray("amounts")
        val sameDayExpenses = (0 until exactAmounts.length()).map { i ->
            Expense(
                id = "exact-$i",
                amount = exactAmounts.getDouble(i),
                dateMillis = exactDateMillis,
                categoryId = "cat-food",
                note = "exact",
                transactionType = "expense",
            )
        }
        val exactDayTotals = computeDayTotals(sameDayExpenses)
        val exactPair = exactDayTotals.values.single()
        assertMoney(exact.getDouble("expectedTotal"), exactPair.second, "same-day exact cent sum")
    }

    @Test
    fun allTimeAveragesUseTheMonthsThatContainRows() {
        val wanted = expected.getJSONObject("allTimeAverages")
        val actual = checkNotNull(computeAllTimeAverages(liveExpenses))
        assertEquals(wanted.getInt("monthsCount"), actual.monthsCount)
        assertMoney(wanted.getDouble("averageMonthlyExpenses"), actual.averageMonthlyExpenses, "avg expenses")
        assertMoney(wanted.getDouble("averageMonthlyIncome"), actual.averageMonthlyIncome, "avg income")
        assertMoney(wanted.getDouble("averageMonthlyNet"), actual.averageMonthlyNet, "avg net")
    }

    @Test
    fun budgetProgressExcludesDeletedRowsAndIneligibleCategories() {
        // The deleted row is deliberately included in the input: the function must exclude it.
        val progress = categoryBudgetProgress(budgets, categories, allExpenses)
        val wanted = expected.getJSONArray("budgetProgress")
        assertEquals(wanted.length(), progress.size)
        for (i in 0 until wanted.length()) {
            val row = wanted.getJSONObject(i)
            val actual = progress[i]
            assertEquals(row.getString("categoryId"), actual.budget.categoryId)
            assertMoney(row.getDouble("spent"), actual.spent, "spent")
            assertMoney(row.getDouble("remaining"), actual.remaining, "remaining")
            assertMoney(row.getDouble("overspent"), actual.overspent, "overspent")
            assertMoney(row.getDouble("percent"), actual.percent, "percent")
            assertEquals(row.getString("state"), actual.state)
        }
    }

    @Test
    fun budgetSpendSplitsActualAndUpcoming() {
        val cases = budgetSpendFixture.getJSONArray("cases")
        for (i in 0 until cases.length()) {
            val case = cases.getJSONObject(i)
            val expenses = case.getJSONArray("expenses").collect { o ->
                Expense(
                    id = o.getString("id"),
                    amount = o.getDouble("amount"),
                    dateMillis = o.getLong("dateMillis"),
                    categoryId = o.getString("categoryId"),
                    note = o.optString("note", ""),
                    transactionType = o.optString("transactionType", "expense"),
                    deleted = o.optBoolean("deleted", false),
                )
            }
            val progress = categoryBudgetProgress(
                budgets,
                categories,
                expenses,
                case.getLong("cutoffMillis"),
            )
            val wanted = case.getJSONArray("expected")
            assertEquals("case ${case.getString("name")}", wanted.length(), progress.size)
            for (j in 0 until wanted.length()) {
                val row = wanted.getJSONObject(j)
                val actual = progress[j]
                val label = "${case.getString("name")} / ${row.getString("categoryId")}"
                assertEquals(label, row.getString("categoryId"), actual.budget.categoryId)
                assertMoney(row.getDouble("spent"), actual.spent, "$label spent")
                assertMoney(row.getDouble("spentToDate"), actual.spentToDate, "$label spentToDate")
                assertMoney(row.getDouble("upcoming"), actual.upcoming, "$label upcoming")
                assertMoney(row.getDouble("anticipated"), actual.anticipated, "$label anticipated")
                assertMoney(row.getDouble("remaining"), actual.remaining, "$label remaining")
                assertMoney(row.getDouble("overspent"), actual.overspent, "$label overspent")
                assertMoney(row.getDouble("percent"), actual.percent, "$label percent")
                assertEquals(label, row.getString("state"), actual.state)
            }
        }
    }

    @Test
    fun budgetSpendWithoutCutoffIsTheHistoricalContract() {
        // Callers that do not pass a cutoff (older code, backup-era tests) must see every
        // supplied row as actual, with no invented upcoming amount.
        for (progress in categoryBudgetProgress(budgets, categories, allExpenses)) {
            assertMoney(progress.spent, progress.spentToDate, "spentToDate")
            assertMoney(0.0, progress.upcoming, "upcoming")
            assertMoney(progress.spent, progress.anticipated, "anticipated")
        }
    }

    @Test
    fun budgetAllocationClampsAtZero() {
        val wanted = expected.getJSONArray("budgetAllocation")
        for (i in 0 until wanted.length()) {
            val row = wanted.getJSONObject(i)
            val actual = budgetAllocation(budgets, row.getDouble("global"))
            assertMoney(row.getDouble("total"), actual.total, "total")
            assertMoney(row.getDouble("unallocated"), actual.unallocated!!, "unallocated")
            assertMoney(row.getDouble("overAllocated"), actual.overAllocated, "overAllocated")
        }
        assertNull(budgetAllocation(budgets, null).unallocated)
    }

    @Test
    fun periodComparisonUsesCentExactDeltas() {
        val c = expected.getJSONObject("periodComparison")
        val actual = computePeriodComparison(
            c.getDouble("currentExpenses"),
            c.getDouble("currentIncome"),
            c.getDouble("priorExpenses"),
            c.getDouble("priorIncome"),
            c.getBoolean("hasPriorData"),
        )
        assertMoney(c.getDouble("priorExpensesResult"), actual.priorExpenses, "priorExpenses")
        assertMoney(c.getDouble("priorIncomeResult"), actual.priorIncome, "priorIncome")
        assertMoney(c.getDouble("expenseDelta"), actual.expenseDelta, "expenseDelta")
        assertMoney(c.getDouble("expensePercentageDelta"), actual.expensePercentageDelta!!, "expensePercentageDelta")
        assertMoney(c.getDouble("incomeDelta"), actual.incomeDelta, "incomeDelta")
        assertMoney(c.getDouble("incomePercentageDelta"), actual.incomePercentageDelta!!, "incomePercentageDelta")
        assertMoney(c.getDouble("netDelta"), actual.netDelta, "netDelta")
    }

    @Test
    fun spendingPaceProjectsActivePastAndFutureMonths() {
        val cases = expected.getJSONArray("spendingPace")
        for (i in 0 until cases.length()) {
            val c = cases.getJSONObject(i)
            val actual = checkNotNull(
                computeSpendingPace(
                    c.getDouble("currentExpenses"),
                    c.getLong("rangeStart") to c.getLong("rangeEnd"),
                    c.getLong("nowMillis"),
                    c.getDouble("monthlyBudget"),
                    scheduledExpenses = c.optDouble("scheduledExpenses", 0.0),
                    fixedExpenses = c.optDouble("fixedExpenses", 0.0),
                ),
            ) { "no pace for ${c.getString("case")}" }
            assertMoney(c.optDouble("countedFixed", 0.0), actual.fixedExpenses, "fixedExpenses")
            assertEquals(c.getInt("daysElapsed"), actual.daysElapsed)
            assertEquals(c.getInt("daysInMonth"), actual.daysInMonth)
            assertEquals(c.getLong("nowMillis") >= c.getLong("rangeEnd"), actual.periodComplete)
            assertMoney(c.getDouble("dailyAverage"), actual.dailyAverage, "dailyAverage")
            assertMoney(c.getDouble("projectedTotal"), actual.projectedTotal, "projectedTotal")
            assertMoney(c.getDouble("budget"), actual.budget!!, "budget")
            assertMoney(c.getDouble("currentExpenses"), actual.actualExpenses, "actualExpenses")
            assertEquals(
                "${c.getString("case")} actual-over-budget",
                c.getDouble("currentExpenses") > c.getDouble("monthlyBudget"),
                actual.actualOverBudget,
            )
            if (c.isNull("projectedOverBudget")) {
                assertNull("${c.getString("case")} must not overshoot", actual.projectedOverBudget)
            } else {
                assertMoney(c.getDouble("projectedOverBudget"), actual.projectedOverBudget!!, "projectedOverBudget")
            }
        }
    }

    @Test
    fun oneActualRowPerMatchingMonthlyOrYearlyOccurrenceIsFixed() {
        val section = expected.getJSONObject("fixedCost")
        val templateJson = section.getJSONArray("templates")
        val templates = (0 until templateJson.length()).map { i ->
            val o = templateJson.getJSONObject(i)
            val map = o.keys().asSequence().associateWith { k -> o.get(k).takeUnless { it == JSONObject.NULL } }
            RecurringTemplate.from(o.getString("id"), map)
        }
        val cases = section.getJSONArray("cases")
        for (i in 0 until cases.length()) {
            val c = cases.getJSONObject(i)
            val now = c.optLong("nowMillis", 1768474800000L)
            val (start, end) = checkNotNull(analyticsDateRangeMillis(c.optString("month", "month:2026-01"), now))
            val rows = List(c.optInt("copies", 1)) { index ->
                Expense(
                    id = "fixed-$index",
                    amount = c.getDouble("amount"),
                    dateMillis = now,
                    categoryId = c.getString("categoryId"),
                    note = "",
                    transactionType = c.getString("transactionType"),
                )
            }
            val actual = recurringMonthSpending(templates, rows, now, start, end)
            assertMoney(if (c.getBoolean("fixed")) c.getDouble("amount") else 0.0, actual.fixedMinor / 100.0, c.getString("case"))
        }
    }

    /** FIN-003: a bill due on the 1st in Berlin is not a bill of the previous month in New York. */
    @Test
    fun aBillDueOnTheFirstCountsInThatMonthInAnotherTimeZone() {
        val rent = RecurringTemplate(
            "550e8400-e29b-41d4-a716-446655440000", 40.0, "cat-rent", "", "expense", "monthly", 1,
            "2026-10-01", null, "Europe/Berlin", true, 0, "2026-10-01", 1, 1,
        )
        fun newYork(date: String) = java.time.Instant.parse("${date}T04:00:00Z").toEpochMilli()
        fun pending(from: String, to: String) =
            recurringMonthSpending(listOf(rent), emptyList(), newYork("2026-09-20"), newYork(from), newYork(to)).pendingMinor
        assertEquals(0L, pending("2026-09-01", "2026-10-01"))
        assertEquals(4_000L, pending("2026-10-01", "2026-11-01"))
    }

    @Test
    fun monthlyAndYearlyBillsNotRecordedYetAreAddedOnce() {
        val section = expected.getJSONObject("pendingBills")
        val templateJson = section.getJSONArray("templates")
        val templates = (0 until templateJson.length()).map { i ->
            val o = templateJson.getJSONObject(i)
            val map = o.keys().asSequence().associateWith { k -> o.get(k).takeUnless { it == JSONObject.NULL } }
            RecurringTemplate.from(o.getString("id"), map)
        }
        val rowJson = section.getJSONArray("expenses")
        val rows = (0 until rowJson.length()).map { i ->
            val o = rowJson.getJSONObject(i)
            Expense(
                id = o.getString("id"),
                amount = o.getDouble("amount"),
                dateMillis = o.getLong("dateMillis"),
                categoryId = o.getString("categoryId"),
                note = o.getString("note"),
                transactionType = o.getString("transactionType"),
            )
        }
        val actual = recurringMonthSpending(templates, rows, section.getLong("nowMillis"), section.getLong("rangeStart"), section.getLong("rangeEnd"))
        assertMoney(section.getDouble("total"), actual.pendingMinor / 100.0, "pending bills")
        assertMoney(section.getDouble("recordedFixed"), actual.fixedMinor / 100.0, "actual fixed spending")
    }

    @Test
    fun unrecordedObligationsRemainInForecastUntilRecordedOrSkipped() {
        val section = expected.getJSONObject("overdueBills")
        val template = section.getJSONObject("template").let { o ->
            val fields = o.keys().asSequence().associateWith { key -> o.get(key).takeUnless { it == JSONObject.NULL } }
            RecurringTemplate.from(o.getString("id"), fields)
        }
        fun time(day: Int) = java.time.LocalDate.of(2026, 12, day).atTime(12, 0)
            .atZone(java.time.ZoneId.systemDefault()).toInstant().toEpochMilli()
        for (c in section.getJSONArray("cases").collect { it }) {
            val state = c.getString("state")
            val processed = state in listOf("recorded", "settled", "deleted")
            val startDate = if (state == "backlog") "2020-12-15" else template.startDate
            val templates = listOf(template.copy(
                enabled = state != "paused",
                startDate = startDate,
                nextIndex = if (processed) 1 else 0,
                nextDate = if (processed) "2027-01-15" else startDate,
            ))
            val rows = if (state in listOf("matched", "recorded", "deleted")) {
                listOf(Expense(id = "synthetic-bill", amount = 40.0, transactionType = "expense",
                    categoryId = "cat-rent", dateMillis = time(15), note = "", deleted = state == "deleted"))
            } else emptyList()
            val now = time(c.getInt("day"))
            val (start, end) = checkNotNull(analyticsDateRangeMillis("month:2026-12", now))
            val spending = recurringMonthSpending(templates, rows, now, start, end)
            val label = c.getString("case")
            assertMoney(c.getDouble("pending"), spending.pendingMinor / 100.0, label)
            assertMoney(c.getDouble("overdue"), spending.overdueMinor / 100.0, label)
            assertMoney(c.getDouble("fixed"), spending.fixedMinor / 100.0, label)
            assertEquals(label, state == "matched", spending.inferredPayment)
        }
    }

    @Test
    fun offsetsFollowLocalDatesAcrossDstLeapDaysAndNewYear() {
        for (c in expected.getJSONArray("calendarOffsets").collect { it }) {
            TimeZone.setDefault(TimeZone.getTimeZone(c.getString("zone")))
            val instant = java.time.Instant.parse(c.getString("instant")).toEpochMilli()
            val shifted = localDayStartMillis(instant, c.getInt("days"))
            val localDate = java.time.Instant.ofEpochMilli(shifted)
                .atZone(java.time.ZoneId.systemDefault()).toLocalDate()
            assertEquals(c.getString("zone"), c.getString("localDate"), localDate.toString())
        }
    }

    private fun seededRandom(seed: Long): () -> Long {
        var state = seed
        return {
            state = (state * 1_664_525 + 1_013_904_223) and 0xffff_ffffL
            state
        }
    }

    @Test
    fun seededLedgerTotalsReconcileAcrossCategoriesDaysAndCharts() {
        val fixture = expected.getJSONObject("seededLedger")
        val sizes = fixture.getJSONArray("sizes")
        for (sizeIndex in 0 until sizes.length()) {
            val size = sizes.getInt(sizeIndex)
            val random = seededRandom(fixture.getLong("seed"))
            val expectedMinor = mutableMapOf("expense" to 0L, "income" to 0L, "transfer" to 0L)
            val rows = List(size) { i ->
                val next = random()
                val (type, cents) = when {
                    i % 17 == 0 -> "transfer" to (10_000 + next % 80_000)
                    i % 10 == 0 -> "income" to (50_000 + next % 250_000)
                    else -> "expense" to (150 + next % 25_000)
                }
                expectedMinor[type] = expectedMinor.getValue(type) + cents
                Expense(
                    id = "seed-$i",
                    amount = cents / 100.0,
                    dateMillis = fixture.getLong("startMillis") + (i % fixture.getInt("spanDays")) * 86_400_000L,
                    categoryId = "seed-category-${i % 7}",
                    note = "",
                    transactionType = type,
                )
            }
            fun summarize(part: List<Expense>) =
                buildInsightsState("EUR", emptyList(), part, "all_time", truncated = false)
            fun cents(amount: Double) = Math.round(amount * 100)
            val start = System.nanoTime()
            val state = summarize(rows)
            val days = computeDayTotals(rows)
            println("Financial pipeline $size rows: ${(System.nanoTime() - start) / 1_000_000.0} ms")

            val expense = expectedMinor.getValue("expense")
            val income = expectedMinor.getValue("income")
            val transfer = expectedMinor.getValue("transfer")
            assertEquals(expense / 100.0, state.totalExpenses, 0.0)
            assertEquals(income / 100.0, state.totalIncome, 0.0)
            assertEquals(transfer / 100.0, state.totalTransfers, 0.0)
            assertEquals(expense, state.expensesByCategory.values.sumOf(::cents))
            assertEquals(expense, days.values.sumOf { cents(it.second) })
            assertEquals(expense, state.cashFlowTrend.sumOf { cents(it.expense) })
            assertEquals(income, state.cashFlowTrend.sumOf { cents(it.income) })
            assertNotNull(state.allTimeAverages)

            fun totals(state: com.aus.ausgegeben.ui.InsightsUiState): List<Long> = listOf(
                cents(state.totalExpenses), cents(state.totalIncome), cents(state.totalTransfers),
            )
            assertEquals(totals(state), totals(summarize(rows.reversed())))
            val left = totals(summarize(rows.take(1321)))
            val right = totals(summarize(rows.drop(1321)))
            assertEquals(totals(state), left.zip(right, Long::plus))
            val extra = rows.first().copy(id = "temporary-transfer", amount = 0.01, transactionType = "transfer")
            val withExtra = summarize(rows + extra)
            assertEquals(income - expense, cents(withExtra.totalIncome) - cents(withExtra.totalExpenses))
            assertEquals((transfer + 1) / 100.0, withExtra.totalTransfers, 0.0)
            assertEquals(totals(state), totals(summarize((rows + extra).filterNot { it.id == extra.id })))
        }
    }

    @Test
    fun seededProjectionRoundsOnceAndDisplayCurrencyKeepsValue() {
        val fixture = expected.getJSONObject("seededLedger")
        val seed = fixture.getLong("seed")
        val random = seededRandom(seed)
        repeat(fixture.getInt("projectionCases")) { i ->
            val day = i % 31 + 1
            val actual = random() % 10_000_000
            val fixed = random() % (actual + 1)
            val scheduled = random() % 10_000
            val now = java.time.LocalDate.of(2026, 12, day).atTime(12, 0)
                .atZone(java.time.ZoneId.systemDefault()).toInstant().toEpochMilli()
            val range = analyticsDateRangeMillis("month:2026-12", now)
            val pace = checkNotNull(computeSpendingPace(actual / 100.0, range, now, null, scheduled / 100.0, fixed / 100.0))
            val expectedProjection = fixed + scheduled + Math.round((actual - fixed) * 31.0 / day)
            assertEquals("seed $seed, case $i", expectedProjection / 100.0, pace.projectedTotal, 0.0)
            assertTrue(pace.projectedTotal >= actual / 100.0)
            val value = actual / 100.0
            for (currency in CurrencyUtils.supportedCurrencies) {
                val numericDisplay = CurrencyUtils.formatAmount(value, currency, language = "en")
                    .filter { it in '0'..'9' || it == '.' || it == ',' }
                assertEquals(value, checkNotNull(CurrencyUtils.parseAmount(numericDisplay, Locale.US)), 0.0)
            }
        }
    }

    @Test
    fun monthRangesResolveAtLocalMidnightIncludingDst() {
        val wanted = expected.getJSONObject("periodRanges")
        for (key in wanted.keys()) {
            val range = wanted.getJSONArray(key)
            val actual = checkNotNull(analyticsDateRangeMillis(key, 1768474800000L)) { "no range for $key" }
            assertEquals(key, range.getLong(0), actual.first)
            assertEquals(key, range.getLong(1), actual.second)
        }
    }

    @Test
    fun csvAmountsRenderTwoDecimalsAtEveryCentBoundary() {
        val wanted = expected.getJSONObject("csvAmounts")
        for (amount in wanted.keys()) {
            assertEquals(amount, wanted.getString(amount), ExportUtils.formatAmountCell(amount.toDouble()))
        }
    }

    @Test
    fun backupJsonKeepsExactAmountsAndOmitsSoftDeletedRows() {
        val wanted = expected.getJSONObject("backupAmounts")
        val json = JSONObject(
            BackupFormat.createBackupJson(
                preferences = BackupFormat.BackupPreferences(currency = fixture.getString("currency"), monthlyBudget = null),
                categories = categories,
                expenses = allExpenses,
                appVersion = "parity",
                exportedAt = "2026-10-01T00:00:00Z",
                categoryBudgets = budgets,
                schemaVersion = 3,
            ),
        )
        val rows = json.getJSONArray("expenses")
        val ids = (0 until rows.length()).map { rows.getJSONObject(it).getString("id") }.sorted()
        val included = wanted.getJSONArray("includedIds").strings()
        assertEquals(included.sorted(), ids)
        for (i in 0 until rows.length()) {
            val row = rows.getJSONObject(i)
            val source = allExpenses.first { it.id == row.getString("id") }
            assertMoney(source.amount, row.getDouble("amount"), row.getString("id"))
        }
        val excluded = wanted.getJSONArray("excludedIds").strings()
        excluded.forEach { assertTrue("$it must not be exported", it !in ids) }
    }

    @Test
    fun roundTrippedBackupAmountsAggregateToTheSameTotals() {
        // Scope: this is a serialization round trip, not a restore. It proves the JSON written by
        // BackupFormat.createBackupJson re-reads to the same cent values, so re-aggregating those
        // rows matches the aggregate of the originals. The Firestore round trip itself (rules,
        // merge/replace/rollback, retries) is covered elsewhere: rel1/rel3/rel6 here and
        // web/emulator/backupRestore.test.ts + restoreRevisionAdversarial.test.ts.
        val json = JSONObject(
            BackupFormat.createBackupJson(
                preferences = BackupFormat.BackupPreferences(currency = fixture.getString("currency"), monthlyBudget = null),
                categories = categories,
                expenses = allExpenses,
                appVersion = "parity",
                exportedAt = "2026-10-01T00:00:00Z",
                categoryBudgets = budgets,
                schemaVersion = 3,
            ),
        )
        val restored = json.getJSONArray("expenses").let { rows ->
            (0 until rows.length()).map { i ->
                val row = rows.getJSONObject(i)
                Expense(
                    id = row.getString("id"),
                    amount = row.getDouble("amount"),
                    dateMillis = row.getLong("dateMillis"),
                    categoryId = row.getString("categoryId"),
                    note = row.getString("note"),
                    transactionType = row.getString("transactionType"),
                )
            }
        }
        val before = buildInsightsState("EUR", categories, liveExpenses, AnalyticsPeriod.ALL_TIME.storageKey, false)
        val after = buildInsightsState("EUR", categories, restored, AnalyticsPeriod.ALL_TIME.storageKey, false)
        assertMoney(before.totalExpenses, after.totalExpenses, "expenses after restore")
        assertMoney(before.totalIncome, after.totalIncome, "income after restore")
        assertMoney(before.totalTransfers, after.totalTransfers, "transfers after restore")
        assertEquals(categoryTotals(before), categoryTotals(after))
    }
}
