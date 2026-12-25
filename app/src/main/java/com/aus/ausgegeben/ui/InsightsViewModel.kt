package com.aus.ausgegeben.ui

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.aus.ausgegeben.data.CategoryActions
import com.aus.ausgegeben.data.AnalyticsExpenseSnapshot
import com.aus.ausgegeben.data.ExpenseActions
import com.aus.ausgegeben.data.TransactionPreferences
import com.aus.ausgegeben.data.entity.Category
import com.aus.ausgegeben.data.RecurringRepository
import com.aus.ausgegeben.data.auth.AuthRepository
import com.aus.ausgegeben.data.entity.Expense
import com.aus.ausgegeben.data.entity.RecurringTemplate
import kotlinx.coroutines.flow.Flow
import com.aus.ausgegeben.util.AllTimeAverages
import com.aus.ausgegeben.util.AnalyticsPeriod
import com.aus.ausgegeben.util.CashFlowPoint
import com.aus.ausgegeben.util.CategoryMover
import com.aus.ausgegeben.util.CurrencyUtils
import com.aus.ausgegeben.util.PeriodComparison
import com.aus.ausgegeben.util.SpendingPace
import com.aus.ausgegeben.util.analyticsDateRangeMillis
import com.aus.ausgegeben.util.analyticsPeriodOptionFromStorage
import com.aus.ausgegeben.util.computeAllTimeAverages
import com.aus.ausgegeben.util.computeCashFlowTrend
import com.aus.ausgegeben.util.computeCategoryMovers
import com.aus.ausgegeben.util.computePeriodComparison
import com.aus.ausgegeben.util.computeSpendingPace
import com.aus.ausgegeben.util.isComparisonToDate
import com.aus.ausgegeben.util.RecurringMonthSpending
import com.aus.ausgegeben.util.recurringMonthSpending
import com.aus.ausgegeben.util.localDayFlow
import com.aus.ausgegeben.util.previousPeriodRange
import com.aus.ausgegeben.util.startOfTomorrowMillis
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject

data class InsightsUiState(
    val budgetCategories: List<Category> = emptyList(),
    val budgetExpenses: List<Expense> = emptyList(),
    val categoryBudgetProgress: List<com.aus.ausgegeben.data.entity.CategoryBudgetProgress> = emptyList(),
    val budgetIncomplete: Boolean = true,
    /**
     * Local-midnight start of tomorrow, used to split a category budget into actual
     * (dated before it) and upcoming (dated at/after it) spending.
     */
    val budgetCutoffMillis: Long = Long.MAX_VALUE,
    val periodKey: String = AnalyticsPeriod.THIS_MONTH.storageKey,
    val periodLabel: String = "",
    val totalExpenses: Double = 0.0,
    val totalIncome: Double = 0.0,
    val totalTransfers: Double = 0.0,
    val currency: String = "EUR",
    val expensesByCategory: Map<Category, Double> = emptyMap(),
    val incomeByCategory: Map<Category, Double> = emptyMap(),
    val transfersByCategory: Map<Category, Double> = emptyMap(),
    val cashFlowTrend: List<CashFlowPoint> = emptyList(),
    val comparison: PeriodComparison? = null,
    /** True when the month is still in progress and the prior period is cut to the same days. */
    val comparisonToDate: Boolean = false,
    val pace: SpendingPace? = null,
    val categoryMovers: List<CategoryMover> = emptyList(),
    val allTimeAverages: AllTimeAverages? = null,
    val isLoading: Boolean = true,
    /** True when all-time analytics used a soft-capped expense fetch. */
    val dataTruncated: Boolean = false,
    val historyProvisional: Boolean = false,
    val periodProvisional: Boolean = false,
)

@HiltViewModel
class InsightsViewModel internal constructor(
    private val categoryActions: CategoryActions,
    private val expenseActions: ExpenseActions,
    private val preferenceManager: TransactionPreferences,
    /** The signed-in user's recurring templates: their bills are counted once in the pace. */
    private val recurringTemplates: Flow<List<RecurringTemplate>>,
) : ViewModel() {

    @Inject
    @OptIn(ExperimentalCoroutinesApi::class)
    constructor(
        categoryActions: CategoryActions,
        expenseActions: ExpenseActions,
        preferenceManager: TransactionPreferences,
        recurringRepository: RecurringRepository,
        authRepository: AuthRepository,
    ) : this(
        categoryActions,
        expenseActions,
        preferenceManager,
        authRepository.authState.flatMapLatest { user ->
            if (user == null) flowOf(emptyList()) else recurringRepository.observe(user.uid).map { it.rows }
        },
    )

    /** Without a template source (previews and screenshot tests): no bill is treated as recurring. */
    constructor(
        categoryActions: CategoryActions,
        expenseActions: ExpenseActions,
        preferenceManager: TransactionPreferences,
    ) : this(categoryActions, expenseActions, preferenceManager, flowOf(emptyList()))

    private val _periodKey = MutableStateFlow(AnalyticsPeriod.THIS_MONTH.storageKey)

    /**
     * The period together with today's date. The query ranges and the "same days last
     * month" cut-off depend on both, so a screen kept open past midnight moves on to the
     * new day instead of staying on the one it was opened on. Mirrors web useLocalDay.
     */
    private val periodAndDay = combine(_periodKey, localDayFlow()) { periodKey, day -> periodKey to day }

    @OptIn(ExperimentalCoroutinesApi::class)
    private val scopedAndPriorExpensesFlow = periodAndDay
        .map { (periodKey, day) -> analyticsDateRangeMillis(periodKey, day) to previousPeriodRange(periodKey, day) }
        // A past month's ranges are the same every day: only re-query when they really move.
        .distinctUntilChanged()
        .flatMapLatest { (range, prior) ->
            val currentFlow = if (range == null) {
                expenseActions.analyticsExpenses
            } else {
                expenseActions.getRecordExpensesInRange(range.first, range.second)
                    .map { AnalyticsExpenseSnapshot(it) }
            }
            val priorFlow = if (prior == null) {
                flowOf(emptyList())
            } else {
                expenseActions.getExpensesInRange(prior.second.first, prior.second.second)
            }
            combine(currentFlow, priorFlow) { current, previous -> current to previous }
        }

    private val prefsTupleFlow = combine(
        preferenceManager.currencyFlow,
        preferenceManager.monthlyBudgetFlow,
        // The template snapshot re-emits on metadata changes; only real edits matter here.
        recurringTemplates.distinctUntilChanged(),
    ) { currency, budget, templates -> Triple(currency, budget, templates) }

    private val baseState: StateFlow<InsightsUiState> = combine(
        prefsTupleFlow,
        categoryActions.allCategories,
        scopedAndPriorExpensesFlow,
        // With the day, so the state is rebuilt for the new date even if no row changed.
        periodAndDay,
    ) { (currency, monthlyBudget, templates), categories, (snapshot, priorExpenses), (periodKey, _) ->
        buildInsightsState(
            currency = currency,
            categories = categories,
            scoped = snapshot.expenses,
            priorExpenses = priorExpenses,
            periodKey = periodKey,
            monthlyBudget = monthlyBudget,
            truncated = snapshot.truncated,
            historyProvisional = snapshot.provisional,
            recurringTemplates = templates,
        )
    }
        .flowOn(Dispatchers.Default)
        .distinctUntilChanged { previous, current ->
            insightsStatesEquivalent(previous, current)
        }
        .stateIn(
            scope = viewModelScope,
            started = SharingStarted.WhileSubscribed(5000),
            initialValue = InsightsUiState()
        )

    val uiState: StateFlow<InsightsUiState> = combine(baseState, expenseActions.categoryBudgets, expenseActions.recordIncomplete) { state, budgets, incomplete ->
        state.copy(
            categoryBudgetProgress = com.aus.ausgegeben.data.entity.categoryBudgetProgress(
                budgets.budgets, state.budgetCategories, state.budgetExpenses, state.budgetCutoffMillis,
            ),
            budgetIncomplete = incomplete || budgets.incomplete || budgets.error,
            periodProvisional = state.periodKey != AnalyticsPeriod.ALL_TIME.storageKey && incomplete,
        )
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000), InsightsUiState())

    init {
        viewModelScope.launch {
            _periodKey.value = analyticsPeriodOptionFromStorage(
                preferenceManager.analyticsPeriodFlow.first()
            ).storageKey
        }
    }

    fun setPeriodKey(periodKey: String) {
        _periodKey.value = periodKey
        viewModelScope.launch {
            preferenceManager.updateAnalyticsPeriodKey(periodKey)
        }
    }
}

/**
 * Stand-in for a category an expense still points at but which no longer exists, so the
 * amount stays visible in the breakdown instead of vanishing from it. Name and colour
 * match the web client's fallback (`cat?.name ?? '?'`, `0xff7eb0e8`) so the same orphan
 * looks the same on both clients. The id is the dangling categoryId, which keeps distinct
 * orphans in distinct rows and keeps [categoryMapsEquivalent] comparisons stable.
 */
internal fun orphanCategoryPlaceholder(categoryId: String): Category = Category(
    id = categoryId,
    name = "?",
    iconName = "help",
    colorInt = 0xff7eb0e8.toInt(),
)

/**
 * Pure, and separated from the ViewModel so the totals/rounding/grouping logic can be
 * tested directly instead of only through the combine/flowOn/stateIn pipeline — the same
 * reasoning categoriesAfterMove was pulled out of CategoryViewModel for.
 */
internal fun buildInsightsState(
    currency: String,
    categories: List<Category>,
    scoped: List<Expense>,
    periodKey: String,
    truncated: Boolean,
    priorExpenses: List<Expense> = emptyList(),
    monthlyBudget: Double? = null,
    nowMillis: Long = System.currentTimeMillis(),
    recurringTemplates: List<RecurringTemplate> = emptyList(),
    historyProvisional: Boolean = false,
): InsightsUiState {
    val categoryById = categories.associateBy { it.id }

    var totalExpenses = 0L
    var totalIncome = 0L
    var totalTransfers = 0L
    val expenseTotals = mutableMapOf<String, Long>()
    val incomeTotals = mutableMapOf<String, Long>()
    val transferTotals = mutableMapOf<String, Long>()

    for (expense in scoped) {
        when {
            expense.isTransfer() -> {
                val minor = CurrencyUtils.toMinorUnits(expense.amount)
                totalTransfers += minor
                transferTotals[expense.categoryId] =
                    (transferTotals[expense.categoryId] ?: 0L) + minor
            }
            expense.isIncome() -> {
                val minor = CurrencyUtils.toMinorUnits(expense.amount)
                totalIncome += minor
                incomeTotals[expense.categoryId] =
                    (incomeTotals[expense.categoryId] ?: 0L) + minor
            }
            expense.isExpense() -> {
                val minor = CurrencyUtils.toMinorUnits(expense.amount)
                totalExpenses += minor
                expenseTotals[expense.categoryId] =
                    (expenseTotals[expense.categoryId] ?: 0L) + minor
            }
        }
    }

    // Round like web's computeTotals / groupByCategory: repeated Double addition leaves
    // artefacts (0.1 + 0.2), and unrounded values leaked into the distinctUntilChanged
    // comparison below, so equivalent states could look different.
    //
    // An expense whose category no longer exists keeps its own row rather than being
    // dropped. mapNotNull used to discard it, which made the breakdown silently disagree
    // with the headline total — the money left the chart with no indication, while the
    // "Spent" figure above it still counted the row. Orphans are reachable (see
    // deleteCategory's unfixable rows), and the web client has always shown them as "?".
    fun mapTotals(totals: Map<String, Long>): Map<Category, Double> =
        totals.map { (categoryId, amount) ->
            val category = categoryById[categoryId] ?: orphanCategoryPlaceholder(categoryId)
            category to CurrencyUtils.fromMinorUnits(amount)
        }.toMap()

    val range = analyticsDateRangeMillis(periodKey, nowMillis)

    val comparison: PeriodComparison?
    val pace: SpendingPace?
    val categoryMovers: List<CategoryMover>
    val allTimeAverages: AllTimeAverages?

    if (range != null) {
        var priorTotalExpenses = 0L
        var priorTotalIncome = 0L
        // Transfers are excluded from both totals, so a prior period holding only
        // transfers has nothing to compare against and must read as "no prior data".
        var hasPriorData = false
        val priorExpenseTotals = mutableMapOf<String, Long>()

        for (expense in priorExpenses) {
            when {
                expense.isIncome() -> {
                    hasPriorData = true
                    priorTotalIncome += CurrencyUtils.toMinorUnits(expense.amount)
                }
                expense.isExpense() -> {
                    hasPriorData = true
                    val minor = CurrencyUtils.toMinorUnits(expense.amount)
                    priorTotalExpenses += minor
                    priorExpenseTotals[expense.categoryId] =
                        (priorExpenseTotals[expense.categoryId] ?: 0L) + minor
                }
            }
        }

        // In a month still in progress, rows dated after today are scheduled, not spent:
        // the comparison and movers use only rows up to today (priorExpenses is already cut
        // to the same days), and pace extrapolates those and adds the scheduled rows once.
        // Otherwise a bill logged before it is due read as daily spending ("over budget")
        // and was compared against a prior month cut short. Mirrors web computePeriodInsights.
        val inProgress = nowMillis >= range.first && nowMillis < range.second
        val cutoff = startOfTomorrowMillis(nowMillis)
        var toDateExpenses = 0L
        var toDateIncome = 0L
        var scheduledExpenses = 0L
        val toDateExpenseTotals = mutableMapOf<String, Long>()
        for (expense in scoped) {
            val scheduled = inProgress && expense.dateMillis >= cutoff
            when {
                expense.isIncome() -> if (!scheduled) toDateIncome += CurrencyUtils.toMinorUnits(expense.amount)
                expense.isExpense() -> {
                    val minor = CurrencyUtils.toMinorUnits(expense.amount)
                    if (scheduled) {
                        scheduledExpenses += minor
                    } else {
                        toDateExpenses += minor
                        toDateExpenseTotals[expense.categoryId] =
                            (toDateExpenseTotals[expense.categoryId] ?: 0L) + minor
                    }
                }
            }
        }
        val recurring = if (inProgress && recurringTemplates.isNotEmpty()) {
            recurringMonthSpending(recurringTemplates, scoped, nowMillis, range.first, range.second)
        } else {
            RecurringMonthSpending()
        }

        comparison = computePeriodComparison(
            currentExpenses = CurrencyUtils.fromMinorUnits(toDateExpenses),
            currentIncome = CurrencyUtils.fromMinorUnits(toDateIncome),
            priorExpenses = CurrencyUtils.fromMinorUnits(priorTotalExpenses),
            priorIncome = CurrencyUtils.fromMinorUnits(priorTotalIncome),
            hasPriorData = hasPriorData,
        )

        pace = computeSpendingPace(
            currentExpenses = CurrencyUtils.fromMinorUnits(toDateExpenses),
            rangeMillis = range,
            nowMillis = nowMillis,
            monthlyBudget = monthlyBudget,
            scheduledExpenses = CurrencyUtils.fromMinorUnits(scheduledExpenses + recurring.pendingMinor),
            fixedExpenses = CurrencyUtils.fromMinorUnits(recurring.fixedMinor),
        )?.copy(
            pendingRecurring = CurrencyUtils.fromMinorUnits(recurring.pendingMinor),
            overdueRecurring = CurrencyUtils.fromMinorUnits(recurring.overdueMinor),
            inferredRecurringPayment = recurring.inferredPayment,
        )

        // Without a prior period every category would read "0.00 → X", contradicting the
        // comparison card's "first recorded month".
        categoryMovers = if (hasPriorData) {
            computeCategoryMovers(
                currentExpensesMap = toDateExpenseTotals.mapValues { CurrencyUtils.fromMinorUnits(it.value) },
                priorExpensesMap = priorExpenseTotals.mapValues { CurrencyUtils.fromMinorUnits(it.value) },
                categories = categories,
                maxMovers = 3,
            )
        } else {
            emptyList()
        }
        allTimeAverages = null
    } else {
        comparison = null
        pace = null
        categoryMovers = emptyList()
        allTimeAverages = computeAllTimeAverages(scoped)
    }

    return InsightsUiState(
        budgetCategories = categories,
        budgetExpenses = scoped,
        periodKey = periodKey,
        periodLabel = analyticsPeriodOptionFromStorage(periodKey, nowMillis).label,
        totalExpenses = CurrencyUtils.fromMinorUnits(totalExpenses),
        totalIncome = CurrencyUtils.fromMinorUnits(totalIncome),
        totalTransfers = CurrencyUtils.fromMinorUnits(totalTransfers),
        currency = currency,
        expensesByCategory = mapTotals(expenseTotals),
        incomeByCategory = mapTotals(incomeTotals),
        transfersByCategory = mapTotals(transferTotals),
        cashFlowTrend = scoped.computeCashFlowTrend(periodKey, nowMillis),
        comparison = comparison,
        comparisonToDate = isComparisonToDate(periodKey, nowMillis),
        pace = pace,
        categoryMovers = categoryMovers,
        allTimeAverages = allTimeAverages,
        isLoading = false,
        budgetCutoffMillis = startOfTomorrowMillis(nowMillis),
        // Reported by the listener; re-deriving from scoped.size could not tell a
        // complete result of exactly the cap from a truncated one.
        dataTruncated = periodKey == AnalyticsPeriod.ALL_TIME.storageKey && truncated,
        historyProvisional = periodKey == AnalyticsPeriod.ALL_TIME.storageKey && historyProvisional,
    )
}

internal fun insightsStatesEquivalent(previous: InsightsUiState, current: InsightsUiState): Boolean {
    if (previous.periodKey != current.periodKey ||
        previous.budgetCategories != current.budgetCategories ||
        previous.budgetExpenses != current.budgetExpenses ||
        previous.periodLabel != current.periodLabel ||
        previous.currency != current.currency ||
        previous.budgetCutoffMillis != current.budgetCutoffMillis ||
        previous.totalExpenses != current.totalExpenses ||
        previous.totalIncome != current.totalIncome ||
        previous.totalTransfers != current.totalTransfers ||
        previous.dataTruncated != current.dataTruncated ||
        previous.historyProvisional != current.historyProvisional ||
        previous.comparison != current.comparison ||
        previous.pace != current.pace ||
        previous.categoryMovers != current.categoryMovers ||
        previous.allTimeAverages != current.allTimeAverages ||
        previous.cashFlowTrend != current.cashFlowTrend
    ) {
        return false
    }
    return categoryMapsEquivalent(previous.expensesByCategory, current.expensesByCategory) &&
        categoryMapsEquivalent(previous.incomeByCategory, current.incomeByCategory) &&
        categoryMapsEquivalent(previous.transfersByCategory, current.transfersByCategory)
}

internal fun categoryMapsEquivalent(
    previous: Map<Category, Double>,
    current: Map<Category, Double>,
): Boolean {
    if (previous.size != current.size) return false
    return previous.all { (category, amount) ->
        current.entries.any { (other, otherAmount) ->
            other.id == category.id && otherAmount == amount
        }
    }
}
