package com.aus.ausgegeben.ui

import androidx.compose.animation.*
import androidx.compose.animation.core.*
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Analytics
import androidx.compose.material.icons.rounded.CloudOff
import androidx.compose.material.icons.rounded.Visibility
import androidx.compose.material.icons.rounded.VisibilityOff
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import java.text.NumberFormat
import java.time.LocalDate
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.animation.core.Animatable
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.aus.ausgegeben.R
import com.aus.ausgegeben.data.entity.Category
import com.aus.ausgegeben.ui.components.*
import com.aus.ausgegeben.ui.theme.*
import com.aus.ausgegeben.util.*
import kotlin.math.abs

private object BillsAuroraTokens {
    @Composable
    fun slate() = readableSecondaryColor()

    @Composable
    fun labelStyle() = sectionLabelStyle()
}

@OptIn(ExperimentalFoundationApi::class, ExperimentalLayoutApi::class)
@Composable
fun BillsScreen(
    viewModel: InsightsViewModel,
    currencyCode: String = "EUR",
    privacyMode: Boolean = false,
    onTogglePrivacyMode: () -> Unit = {},
    dataError: String? = null,
    onRetryDataError: () -> Unit = {},
    onAddTransaction: () -> Unit = {},
    onManageBudgets: () -> Unit = {},
    onDrillDownCategory: ((categoryId: String, periodKey: String, typeFilter: String) -> Unit)? = null,
    modifier: Modifier = Modifier
) {
    val uiState by viewModel.uiState.collectAsStateWithLifecycle()
    val isWide = isWideScreen()
    val hasAnalytics = remember(uiState.expensesByCategory, uiState.incomeByCategory, uiState.transfersByCategory, uiState.pace?.pendingRecurring) {
        uiState.expensesByCategory.isNotEmpty() ||
        uiState.incomeByCategory.isNotEmpty() ||
        uiState.transfersByCategory.isNotEmpty() ||
        (uiState.pace?.pendingRecurring ?: 0.0) > 0
    }

    val localDay by remember { localDayFlow() }.collectAsStateWithLifecycle(initialValue = LocalDate.now())
    val displayLocale = CurrencyUtils.localeForDisplay()
    val periodOptions = remember(localDay, displayLocale) { analyticsPeriodOptions(monthsBack = 14) }
    val expenseTotal = uiState.totalExpenses
    val incomeTotal = uiState.totalIncome
    // F-05: the totals dock keeps its all-period value, but the current month is labelled
    // and split into actual vs upcoming so it cannot be read as money already spent.
    val currentMonthRange = remember(localDay) { AnalyticsPeriod.THIS_MONTH.dateRangeMillis() }
    val isCurrentMonth = remember(uiState.periodKey, currentMonthRange) {
        analyticsDateRangeMillis(uiState.periodKey) == currentMonthRange
    }
    val (actualExpense, upcomingExpense, upcomingIncome) = remember(
        isCurrentMonth,
        uiState.budgetExpenses,
        uiState.budgetCutoffMillis,
    ) {
        if (!isCurrentMonth) {
            Triple(0.0, 0.0, 0.0)
        } else {
            val actual = uiState.budgetExpenses.asSequence()
                .filter { it.isExpense() && it.dateMillis < uiState.budgetCutoffMillis }
                .map { it.amount }
                .sumMoney()
            val upcomingExp = uiState.budgetExpenses.asSequence()
                .filter { it.isExpense() && it.dateMillis >= uiState.budgetCutoffMillis }
                .map { it.amount }
                .sumMoney()
            val upcomingInc = uiState.budgetExpenses.asSequence()
                .filter { it.isIncome() && it.dateMillis >= uiState.budgetCutoffMillis }
                .map { it.amount }
                .sumMoney()
            Triple(actual, upcomingExp, upcomingInc)
        }
    }
    val selectedPeriodLabel = remember(uiState.periodKey, uiState.periodLabel, periodOptions) {
        if (uiState.periodKey == "all_time") {
            null
        } else {
            uiState.periodLabel.ifBlank { periodOptions.getOrNull(1)?.label ?: periodOptions.first().label }
        }
    }
    val finalPeriodLabel = selectedPeriodLabel ?: stringResource(R.string.period_all_time)

    // Motion: Track period changes to trigger island stagger
    val entranceKey = remember(uiState.periodKey) { Any() }

    // Pillar 1: Ambient Aurora Canvas
    Box(modifier = modifier.fillMaxSize().background(AppAurora.background())) {
        Box(modifier = Modifier.fillMaxSize().background(AppAurora.brush()))

        // Law: Centered Monolith constraint for large displays
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(horizontal = if (isWide) 32.dp else 0.dp),
            contentAlignment = Alignment.TopCenter
        ) {
            LazyColumn(
                modifier = Modifier
                    .fillMaxHeight()
                    .widthIn(max = 800.dp),
                contentPadding = tabScreenListBottomPadding()
            ) {
                item(key = "title") {
                    ScreenTitle(
                        title = stringResource(R.string.screen_bills),
                        action = {
                            Row(
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                AppIconButton(
                                    onClick = onTogglePrivacyMode,
                                    icon = if (privacyMode) Icons.Rounded.VisibilityOff else Icons.Rounded.Visibility,
                                    contentDescription = stringResource(
                                        if (privacyMode) R.string.privacy_mode_show else R.string.privacy_mode_hide
                                    ),
                                    tint = if (privacyMode) MaterialTheme.colorScheme.primary else readableSecondaryColor(),
                                )
                                if (isWide && hasAnalytics) {
                                    AppButton(
                                        onClick = onAddTransaction,
                                        containerColor = MaterialTheme.colorScheme.primary,
                                        contentColor = contrastColorOn(MaterialTheme.colorScheme.primary),
                                    ) {
                                        Text(stringResource(R.string.nav_add_transaction))
                                    }
                                }
                            }
                        },
                    )
                }

                stickyHeader(key = "period") {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(AppAurora.background())
                    ) {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = AppSpacing.md, vertical = AppSpacing.xs),
                        ) {
                            AnalyticsPeriodPicker(
                                options = periodOptions,
                                selectedKey = uiState.periodKey,
                                selectedLabel = finalPeriodLabel,
                                onSelected = { viewModel.setPeriodKey(it.storageKey) },
                            )
                        }
                        HorizontalDivider(
                            thickness = 0.5.dp,
                            color = appDividerColor(),
                        )
                    }
                }

                item(key = "category_budgets") {
                    if (isCurrentMonth) {
                        CategoryBudgetProgressSection(
                            progress = uiState.categoryBudgetProgress,
                            incomplete = uiState.budgetIncomplete,
                            currency = currencyCode,
                            privacyMode = privacyMode,
                            onManage = onManageBudgets,
                        )
                    }
                }
                if (!uiState.isLoading && (uiState.historyProvisional || uiState.periodProvisional)) {
                    item(key = "provisional") {
                        DataTruncatedBanner(
                            modifier = Modifier.padding(horizontal = AppSpacing.md, vertical = AppSpacing.xs),
                            message = stringResource(R.string.insights_history_provisional),
                        )
                    }
                }
                if (!uiState.isLoading && uiState.dataTruncated) {
                    item(key = "truncated") {
                        DataTruncatedBanner(
                            modifier = Modifier.padding(horizontal = AppSpacing.md, vertical = AppSpacing.xs),
                        )
                    }
                }
                if (uiState.isLoading) {
                    item(key = "loading") {
                        AppLoadingState()
                    }
                } else if (dataError != null && !hasAnalytics) {
                    item(key = "error") {
                        EmptyStateMessage(
                            icon = Icons.Rounded.CloudOff,
                            title = stringResource(R.string.record_error_title),
                            subtitle = stringResource(R.string.snackbar_data_listener_error),
                            actionLabel = stringResource(R.string.record_error_retry),
                            onAction = onRetryDataError,
                        )
                    }
                } else if (!hasAnalytics) {
                    item(key = "empty") {
                        EmptyStateMessage(
                            icon = Icons.Rounded.Analytics,
                            title = stringResource(R.string.bills_empty_title),
                            subtitle = stringResource(R.string.bills_empty_subtitle),
                            actionLabel = stringResource(R.string.nav_add_transaction),
                            onAction = onAddTransaction,
                        )
                    }
                } else {
                    if (expenseTotal > 0 || incomeTotal > 0) {
                        item(key = "overview") {
                            val reduceMotion = rememberReduceMotion()
                            val revealAlpha = remember(entranceKey) { Animatable(if (reduceMotion) 1f else 0f) }
                            LaunchedEffect(entranceKey, reduceMotion) {
                                if (reduceMotion) {
                                    revealAlpha.snapTo(1f)
                                    return@LaunchedEffect
                                }
                                revealAlpha.animateTo(1f, tween(420, delayMillis = 40))
                            }
                            Box(
                                modifier = Modifier
                                    .graphicsLayer { alpha = revealAlpha.value }
                            ) {
                                IncomeExpenseOverviewChart(
                                    expenseTotal = expenseTotal,
                                    incomeTotal = incomeTotal,
                                    currencyCode = currencyCode,
                                    actualExpense = actualExpense,
                                    upcomingExpense = upcomingExpense,
                                    upcomingIncome = upcomingIncome,
                                    privacyMode = privacyMode,
                                )
                            }
                        }
                    }

                    if (uiState.pace != null || uiState.comparison != null) {
                        item(key = "smart-metrics") {
                            val revealAlpha = rememberRevealAlpha(entranceKey, durationMillis = 420, delayMillis = 60)
                            Box(
                                modifier = Modifier
                                    .graphicsLayer { alpha = revealAlpha }
                                    .fillMaxWidth()
                                    .padding(horizontal = AppSpacing.md, vertical = 6.dp)
                            ) {
                                if (isWide && uiState.pace != null && uiState.comparison != null) {
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        horizontalArrangement = Arrangement.spacedBy(16.dp)
                                    ) {
                                        Box(modifier = Modifier.weight(1f)) {
                                            SpendingPaceCard(
                                                pace = uiState.pace!!,
                                                currencyCode = currencyCode,
                                                privacyMode = privacyMode,
                                                provisional = uiState.periodProvisional,
                                            )
                                        }
                                        Box(modifier = Modifier.weight(1f)) {
                                            PeriodComparisonCard(
                                                comparison = uiState.comparison!!,
                                                currencyCode = currencyCode,
                                                toDate = uiState.comparisonToDate,
                                                privacyMode = privacyMode,
                                            )
                                        }
                                    }
                                } else {
                                    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                                        uiState.pace?.let {
                                            SpendingPaceCard(
                                                pace = it,
                                                currencyCode = currencyCode,
                                                privacyMode = privacyMode,
                                                provisional = uiState.periodProvisional,
                                            )
                                        }
                                        uiState.comparison?.let {
                                            PeriodComparisonCard(comparison = it, currencyCode = currencyCode, toDate = uiState.comparisonToDate, privacyMode = privacyMode)
                                        }
                                    }
                                }
                            }
                        }
                    }

                    if (uiState.allTimeAverages != null) {
                        item(key = "all-time-averages") {
                            val revealAlpha = rememberRevealAlpha(entranceKey, durationMillis = 420, delayMillis = 60)
                            Box(
                                modifier = Modifier
                                    .graphicsLayer { alpha = revealAlpha }
                                    .fillMaxWidth()
                                    .padding(horizontal = AppSpacing.md, vertical = 6.dp)
                            ) {
                                AllTimeAveragesCard(
                                    averages = uiState.allTimeAverages!!,
                                    currencyCode = currencyCode,
                                    privacyMode = privacyMode,
                                )
                            }
                        }
                    }

                    if (uiState.categoryMovers.isNotEmpty()) {
                        item(key = "category-movers") {
                            val revealAlpha = rememberRevealAlpha(entranceKey, durationMillis = 420, delayMillis = 80)
                            Box(
                                modifier = Modifier
                                    .graphicsLayer { alpha = revealAlpha }
                                    .fillMaxWidth()
                                    .padding(horizontal = AppSpacing.md, vertical = 6.dp)
                            ) {
                                CategoryMoversCard(
                                    movers = uiState.categoryMovers,
                                    currencyCode = currencyCode,
                                    toDate = uiState.comparisonToDate,
                                    privacyMode = privacyMode,
                                    onCategoryClick = onDrillDownCategory?.let { drill ->
                                        { categoryId -> drill(categoryId, uiState.periodKey, "expense") }
                                    },
                                )
                            }
                        }
                    }

                    if (isWide) {
                        item(key = "islands-grid") {
                            val revealAlpha = rememberRevealAlpha(entranceKey, durationMillis = 420, delayMillis = 100)
                            Box(modifier = Modifier.graphicsLayer { alpha = revealAlpha }) {
                                FlowRow(
                                    modifier = Modifier.fillMaxWidth().padding(horizontal = 8.dp),
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    maxItemsInEachRow = 2
                                ) {
                                if (uiState.expensesByCategory.isNotEmpty()) {
                                    Box(modifier = Modifier.weight(1f)) {
                                        CategoryAnalyticsIsland(
                                            title = stringResource(R.string.bills_section_expenses),
                                            data = uiState.expensesByCategory,
                                            currencyCode = currencyCode,
                                            kind = AnalyticsKind.Expense,
                                            privacyMode = privacyMode,
                                            onCategoryClick = onDrillDownCategory?.let { drill ->
                                                { categoryId -> drill(categoryId, uiState.periodKey, "expense") }
                                            },
                                        )
                                    }
                                }
                                if (uiState.incomeByCategory.isNotEmpty()) {
                                    Box(modifier = Modifier.weight(1f)) {
                                        CategoryAnalyticsIsland(
                                            title = stringResource(R.string.bills_section_income),
                                            data = uiState.incomeByCategory,
                                            currencyCode = currencyCode,
                                            kind = AnalyticsKind.Income,
                                            privacyMode = privacyMode,
                                            onCategoryClick = onDrillDownCategory?.let { drill ->
                                                { categoryId -> drill(categoryId, uiState.periodKey, "income") }
                                            },
                                        )
                                    }
                                }
                                if (uiState.transfersByCategory.isNotEmpty()) {
                                    Box(modifier = Modifier.weight(1f)) {
                                        CategoryAnalyticsIsland(
                                            title = stringResource(R.string.bills_section_transfers),
                                            data = uiState.transfersByCategory,
                                            currencyCode = currencyCode,
                                            kind = AnalyticsKind.Transfer,
                                            privacyMode = privacyMode,
                                            onCategoryClick = onDrillDownCategory?.let { drill ->
                                                { categoryId -> drill(categoryId, uiState.periodKey, "transfer") }
                                            },
                                        )
                                    }
                                }
                                }
                            }
                        }
                    } else {
                        if (uiState.expensesByCategory.isNotEmpty()) {
                            item(key = "expenses-card") {
                                val revealAlpha = rememberRevealAlpha(entranceKey, durationMillis = 500, delayMillis = 100)
                                Box(modifier = Modifier.graphicsLayer { alpha = revealAlpha }) {
                                    CategoryAnalyticsIsland(
                                        title = stringResource(R.string.bills_section_expenses),
                                        data = uiState.expensesByCategory,
                                        currencyCode = currencyCode,
                                        kind = AnalyticsKind.Expense,
                                        privacyMode = privacyMode,
                                        onCategoryClick = onDrillDownCategory?.let { drill ->
                                            { categoryId -> drill(categoryId, uiState.periodKey, "expense") }
                                        },
                                    )
                                }
                            }
                        }

                        if (uiState.incomeByCategory.isNotEmpty()) {
                            item(key = "income-card") {
                                val revealAlpha = rememberRevealAlpha(entranceKey, durationMillis = 500, delayMillis = 250)
                                Box(modifier = Modifier.graphicsLayer { alpha = revealAlpha }) {
                                    CategoryAnalyticsIsland(
                                        title = stringResource(R.string.bills_section_income),
                                        data = uiState.incomeByCategory,
                                        currencyCode = currencyCode,
                                        kind = AnalyticsKind.Income,
                                        privacyMode = privacyMode,
                                        onCategoryClick = onDrillDownCategory?.let { drill ->
                                            { categoryId -> drill(categoryId, uiState.periodKey, "income") }
                                        },
                                    )
                                }
                            }
                        }

                        if (uiState.transfersByCategory.isNotEmpty()) {
                            item(key = "transfers-card") {
                                val revealAlpha = rememberRevealAlpha(entranceKey, durationMillis = 500, delayMillis = 350)
                                Box(modifier = Modifier.graphicsLayer { alpha = revealAlpha }) {
                                    CategoryAnalyticsIsland(
                                        title = stringResource(R.string.bills_section_transfers),
                                        data = uiState.transfersByCategory,
                                        currencyCode = currencyCode,
                                        kind = AnalyticsKind.Transfer,
                                        privacyMode = privacyMode,
                                        onCategoryClick = onDrillDownCategory?.let { drill ->
                                            { categoryId -> drill(categoryId, uiState.periodKey, "transfer") }
                                        },
                                    )
                                }
                            }
                        }
                    }

                    if (uiState.cashFlowTrend.isNotEmpty()) {
                        item(key = "cash-flow") {
                            val revealAlpha = rememberRevealAlpha(entranceKey, durationMillis = 500, delayMillis = 550)
                            Box(
                                modifier = Modifier
                                    .graphicsLayer { alpha = revealAlpha }
                                    .then(if (isWide) Modifier.fillMaxWidth(0.85f) else Modifier),
                                contentAlignment = Alignment.Center
                            ) {
                                CashFlowCard(
                                    trend = uiState.cashFlowTrend,
                                    currencyCode = currencyCode,
                                    periodKey = uiState.periodKey,
                                    privacyMode = privacyMode,
                                )
                            }
                        }
                    }

                    item(key = "footer") { Spacer(Modifier.height(AppSpacing.xxxl)) }
                }
            }
        }
    }
}

@Composable
private fun rememberRevealAlpha(entranceKey: Any, durationMillis: Int, delayMillis: Int): Float {
    val reduceMotion = rememberReduceMotion()
    val revealAlpha = remember(entranceKey) { Animatable(if (reduceMotion) 1f else 0f) }
    LaunchedEffect(entranceKey, reduceMotion) {
        if (reduceMotion) {
            revealAlpha.snapTo(1f)
            return@LaunchedEffect
        }
        revealAlpha.animateTo(1f, tween(durationMillis, delayMillis = delayMillis))
    }
    return revealAlpha.value
}

@Composable
private fun InsightsStatGrid(
    income: Double,
    expense: Double,
    actualExpense: Double,
    upcomingExpense: Double,
    upcomingIncome: Double,
    currencyCode: String,
    modifier: Modifier = Modifier
) {
    val net = CurrencyUtils.fromMinorUnits(CurrencyUtils.toMinorUnits(income) - CurrencyUtils.toMinorUnits(expense))
    // The expense total is "anticipated" only when a future-dated expense is counted; the net
    // is anticipated when either side contributes one.
    val disclosure = totalsDisclosure(upcomingExpense, upcomingIncome)
    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = AppSpacing.md),
        verticalArrangement = Arrangement.spacedBy(AppSpacing.xs),
    ) {
        StatCardRow(
            stats = listOf(
                StatValue(
                    stringResource(if (disclosure.expenseIsAnticipated) R.string.summary_anticipated else R.string.summary_spent),
                    CurrencyUtils.formatAmount(expense, currencyCode),
                    financeExpenseTextColor(),
                ),
                StatValue(
                    stringResource(if (disclosure.netIsAnticipated) R.string.summary_anticipated_net else R.string.chart_net_label),
                    CurrencyUtils.formatAmount(net, currencyCode),
                    if (net >= 0) financeIncomeTextColor() else financeExpenseTextColor(),
                ),
                StatValue(stringResource(R.string.summary_earned), CurrencyUtils.formatAmount(income, currencyCode), financeIncomeTextColor()),
            ),
            spacing = AppSpacing.sm,
            modifier = Modifier.fillMaxWidth(),
        )
        if (disclosure.expenseIsAnticipated) {
            Text(
                text = stringResource(R.string.category_budget_spent_to_date) + ": " +
                    CurrencyUtils.formatAmount(actualExpense, currencyCode) + " · " +
                    stringResource(R.string.category_budget_upcoming) + ": " +
                    CurrencyUtils.formatAmount(upcomingExpense, currencyCode),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

private data class StatValue(val label: String, val value: String, val color: Color)

private val StatValueStyle = TextStyle(fontSize = 13.sp, fontWeight = FontWeight.Bold, fontFeatureSettings = "tnum")
private val StatValueMinSize = 11.sp
private val StatCardHorizontalPadding = 6.dp

/**
 * Three cards side by side when every amount fits its third at a readable size, otherwise
 * one full-width card per value. "1.104.064,70" cannot fit a third of a 320dp phone, and
 * the cards used to shrink it to 9.5sp and then ellipsise it (web parity: the averages
 * row stacks on narrow screens).
 */
@Composable
private fun StatCardRow(
    stats: List<StatValue>,
    spacing: Dp,
    modifier: Modifier = Modifier,
) {
    val measurer = rememberTextMeasurer()
    val density = LocalDensity.current
    BoxWithConstraints(modifier) {
        val columnWidthPx = with(density) {
            ((maxWidth - spacing * (stats.size - 1)) / stats.size - StatCardHorizontalPadding * 2).roundToPx()
        }
        val fitsSideBySide = remember(stats, columnWidthPx, density) {
            val minStyle = StatValueStyle.copy(fontSize = StatValueMinSize)
            stats.all { measurer.measure(it.value, minStyle, softWrap = false, maxLines = 1).size.width <= columnWidthPx }
        }
        if (fitsSideBySide) {
            Row(horizontalArrangement = Arrangement.spacedBy(spacing)) {
                stats.forEach { StatCard(it, Modifier.weight(1f)) }
            }
        } else {
            Column(verticalArrangement = Arrangement.spacedBy(AppSpacing.xs)) {
                stats.forEach { StackedStatCard(it) }
            }
        }
    }
}

@Composable
private fun StatCard(
    stat: StatValue,
    modifier: Modifier = Modifier
) {
    Box(
        modifier = modifier
            .appGlassCard(RoundedCornerShape(AppRadius.md))
            .padding(vertical = 12.dp, horizontal = StatCardHorizontalPadding),
        contentAlignment = Alignment.Center
    ) {
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            modifier = Modifier.fillMaxWidth()
        ) {
            AutoScalingText(
                text = stat.label,
                style = BillsAuroraTokens.labelStyle().copy(
                    fontSize = 11.sp,
                ),
                minFontSize = 8.sp,
                modifier = Modifier.fillMaxWidth()
            )
            Spacer(Modifier.height(4.dp))
            AutoScalingText(
                text = stat.value,
                style = StatValueStyle.copy(color = stat.color),
                minFontSize = StatValueMinSize,
                modifier = Modifier.fillMaxWidth()
            )
        }
    }
}

@Composable
private fun StackedStatCard(stat: StatValue) {
    // Label above the amount, so the amount gets the card's full width.
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .appGlassCard(RoundedCornerShape(AppRadius.md))
            .padding(vertical = 10.dp, horizontal = 14.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Text(
            text = stat.label,
            style = BillsAuroraTokens.labelStyle().copy(fontSize = 11.sp),
        )
        AutoScalingText(
            text = stat.value,
            style = StatValueStyle.copy(fontSize = 15.sp, color = stat.color),
            minFontSize = StatValueMinSize,
            textAlign = TextAlign.Start,
            modifier = Modifier.fillMaxWidth(),
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun CashFlowCard(
    trend: List<CashFlowPoint>,
    currencyCode: String,
    periodKey: String,
    privacyMode: Boolean = false,
) {
    val totalIncome = remember(trend) { trend.map { it.income }.sumMoney() }
    val totalExpense = remember(trend) { trend.map { it.expense }.sumMoney() }
    fun fmt(v: Double) = if (privacyMode) "•••••" else CurrencyUtils.formatAmount(v, currencyCode)

    Box(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 8.dp)
            .appGlassCard()
            .padding(horizontal = 20.dp, vertical = 24.dp)
    ) {
        Column {
            // The legend wraps under the title when the totals line leaves it no room.
            FlowRow(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Column(modifier = Modifier.padding(end = AppSpacing.sm)) {
                    Text(
                        text = stringResource(R.string.chart_cash_flow_title),
                        style = MaterialTheme.typography.titleMedium,
                        color = MaterialTheme.colorScheme.onSurface,
                    )
                    Text(
                        text = stringResource(
                            R.string.chart_cash_flow_subtitle,
                            fmt(totalIncome),
                            fmt(totalExpense),
                        ),
                        style = MaterialTheme.typography.labelSmall,
                        color = readableSecondaryColor(),
                        modifier = Modifier.padding(top = 2.dp)
                    )
                }
                CashFlowLegend()
            }

            Spacer(Modifier.height(24.dp))

            CashFlowChart(
                trend = trend,
                periodKey = periodKey,
                currencyCode = currencyCode,
                privacyMode = privacyMode,
            )

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween
            ) {
                Text(
                    text = trend.firstOrNull()?.label ?: "",
                    style = MaterialTheme.typography.labelSmall,
                    color = readableSecondaryColor()
                )
                if (trend.size >= 3) {
                    val midPoint = trend[trend.size / 2]
                    Text(
                        text = midPoint.label,
                        style = MaterialTheme.typography.labelSmall,
                        color = readableSecondaryColor()
                    )
                }
                if (trend.size >= 2) {
                    Text(
                        text = trend.last().label,
                        style = MaterialTheme.typography.labelSmall,
                        color = readableSecondaryColor()
                    )
                }
            }
        }
    }
}

private enum class AnalyticsKind { Expense, Income, Transfer }

@Composable
private fun CategoryAnalyticsIsland(
    title: String,
    data: Map<Category, Double>,
    currencyCode: String,
    kind: AnalyticsKind = AnalyticsKind.Expense,
    privacyMode: Boolean = false,
    onCategoryClick: ((String) -> Unit)? = null,
) {
    val total = data.values.sumMoney()
    val sorted = remember(data) { data.toList().sortedByDescending { it.second } }
    val chartColors = remember(sorted) {
        harmonizedChartColors(sorted.map { (category, _) -> category.name to category.colorInt })
    }
    val accentColor = when (kind) {
        AnalyticsKind.Income -> financeIncomeTextColor()
        AnalyticsKind.Transfer -> financeTransferColor()
        AnalyticsKind.Expense -> financeExpenseTextColor()
    }
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 8.dp)
            .appGlassCard()
            .padding(horizontal = AppSpacing.lg, vertical = AppSpacing.md)
    ) {
        Column {
            Text(
                text = title,
                style = MaterialTheme.typography.titleMedium.copy(color = accentColor),
                modifier = Modifier.padding(bottom = 4.dp),
            )
            MoneyText(
                text = if (privacyMode) "•••••" else CurrencyUtils.formatAmount(total, currencyCode),
                size = MoneySize.Body,
                color = MaterialTheme.colorScheme.onSurface,
            )

            Column {
                sorted.forEachIndexed { index, (category, amount) ->
                    val color = chartColors[category.name] ?: MaterialTheme.colorScheme.onSurface
                    CategoryMetricRow(
                        category = category,
                        amount = amount,
                        color = color,
                        currencyCode = currencyCode,
                        total = total,
                        showBar = sorted.size > 1,
                        privacyMode = privacyMode,
                        onClick = onCategoryClick?.let { click -> { click(category.id) } },
                    )
                    if (index < sorted.lastIndex) {
                        IosSeparator()
                    }
                }
            }
        }
    }
}

@Composable
private fun CategoryMetricRow(
    category: Category,
    amount: Double,
    color: Color,
    currencyCode: String,
    total: Double,
    showBar: Boolean,
    privacyMode: Boolean = false,
    onClick: (() -> Unit)? = null,
) {
    val share = if (total > 0) (amount / total).coerceIn(0.0, 1.0) else 0.0
    val percent = NumberFormat.getPercentInstance(CurrencyUtils.localeForDisplay()).format(share)
    val filterLabel = stringResource(R.string.insights_filter_by_category, category.name)
    val rowModifier = if (onClick != null) {
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(AppRadius.sm))
            .semantics(mergeDescendants = true) {
                role = Role.Button
                contentDescription = filterLabel
            }
            .smoothClickable { onClick() }
    } else {
        Modifier.fillMaxWidth()
    }
    Column(modifier = rowModifier) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(
                modifier = Modifier
                    .size(28.dp)
                    .appGlassCard(CircleShape),
                contentAlignment = Alignment.Center,
            ) {
                Box(
                    modifier = Modifier
                        .size(10.dp)
                        .clip(CircleShape)
                        .background(color),
                )
            }
            Spacer(Modifier.width(12.dp))
            // The amount drops under the name when both do not fit: beside a seven-digit amount
            // at large text, the name column was a few letters wide ("100%" split in two).
            NameAmountLayout(
                modifier = Modifier.weight(1f),
                name = {
                    Column {
                        Text(
                            text = category.name,
                            style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                            color = MaterialTheme.colorScheme.onSurface,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            text = percent,
                            style = MaterialTheme.typography.labelSmall,
                            color = BillsAuroraTokens.slate(),
                        )
                    }
                },
                amount = {
                    AutoScalingText(
                        text = if (privacyMode) "•••••" else CurrencyUtils.formatAmount(amount, currencyCode),
                        style = TextStyle(
                            fontSize = 14.sp,
                            fontWeight = FontWeight.SemiBold,
                            fontFeatureSettings = "tnum",
                        ),
                        minFontSize = 8.sp,
                        color = MaterialTheme.colorScheme.onSurface,
                        textAlign = TextAlign.End,
                    )
                },
            )
        }
        if (showBar) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(bottom = AppSpacing.sm)
                    .height(4.dp)
                    .clip(CircleShape)
                    .background(MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.12f)),
            ) {
                Box(Modifier.fillMaxWidth(share.toFloat()).fillMaxHeight().background(color))
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun SpendingPaceCard(
    pace: SpendingPace,
    currencyCode: String,
    privacyMode: Boolean = false,
    modifier: Modifier = Modifier,
    provisional: Boolean = false,
) {
    val pct = (pace.daysElapsed.toFloat() / pace.daysInMonth.toFloat()).coerceIn(0f, 1f)
    val overBudget = pace.projectedOverBudget
    fun fmt(v: Double) = if (privacyMode) "•••••" else CurrencyUtils.formatAmount(v, currencyCode)

    Box(
        modifier = modifier
            .fillMaxWidth()
            .appGlassCard()
            .padding(16.dp)
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            // FlowRow: the badge moves under the title when both do not fit. In a Row the badge
            // ("Voraussichtlich 5.999,75 über Budget") was squeezed to one letter per line.
            FlowRow(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalArrangement = Arrangement.spacedBy(6.dp),
                itemVerticalAlignment = Alignment.CenterVertically
            ) {
                Text(
                    text = stringResource(R.string.insights_pace_title),
                    style = BillsAuroraTokens.labelStyle(),
                    modifier = Modifier.padding(end = AppSpacing.xs),
                )
                if (pace.periodComplete) {
                    InsightsBadge(
                        text = stringResource(R.string.insights_month_completed),
                        backgroundColor = MaterialTheme.colorScheme.surfaceVariant,
                        contentColor = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                } else if (!provisional && overBudget != null && CurrencyUtils.toMinorUnits(overBudget) > 0L) {
                    // Approved warning rule: red only when actual spending is already
                    // over; amber when actual is within but the projection is over.
                    val actualOver = pace.actualOverBudget
                    InsightsBadge(
                        text = stringResource(
                            R.string.insights_projected_over_budget,
                            fmt(overBudget),
                        ),
                        backgroundColor = (if (actualOver) financeExpenseColor() else financeWarningColor())
                            .copy(alpha = 0.15f),
                        contentColor = if (actualOver) financeExpenseTextColor() else financeWarningTextColor(),
                    )
                } else if (!provisional && pace.budget != null && pace.daysElapsed > 0 && !pace.actualOverBudget) {
                    InsightsBadge(
                        text = stringResource(R.string.insights_on_track_budget),
                        backgroundColor = financeIncomeColor().copy(alpha = 0.15f),
                        contentColor = financeIncomeTextColor(),
                    )
                } else {
                    InsightsBadge(
                        text = stringResource(
                            R.string.insights_days_elapsed,
                            pace.daysElapsed,
                            pace.daysInMonth
                        ),
                        backgroundColor = MaterialTheme.colorScheme.surfaceVariant,
                        contentColor = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(12.dp)
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = stringResource(R.string.insights_daily_average),
                        style = MaterialTheme.typography.bodySmall,
                        color = BillsAuroraTokens.slate(),
                    )
                    Spacer(Modifier.height(2.dp))
                    AutoScalingText(
                        text = fmt(pace.dailyAverage),
                        style = MaterialTheme.typography.titleMedium.copy(
                            fontWeight = FontWeight.Bold,
                            fontFeatureSettings = "tnum",
                            color = MaterialTheme.colorScheme.onSurface,
                        ),
                        minFontSize = 11.sp,
                        textAlign = TextAlign.Start,
                    )
                }
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = stringResource(R.string.insights_projected_total),
                        style = MaterialTheme.typography.bodySmall,
                        color = BillsAuroraTokens.slate(),
                    )
                    Spacer(Modifier.height(2.dp))
                    AutoScalingText(
                        text = fmt(pace.projectedTotal),
                        style = MaterialTheme.typography.titleMedium.copy(
                            fontWeight = FontWeight.Bold,
                            fontFeatureSettings = "tnum",
                            color = MaterialTheme.colorScheme.primary,
                        ),
                        minFontSize = 11.sp,
                        textAlign = TextAlign.Start,
                    )
                }
            }

            if (!pace.periodComplete && CurrencyUtils.toMinorUnits(pace.fixedExpenses) > 0L) {
                Text(
                    text = stringResource(R.string.insights_pace_fixed_note, fmt(pace.fixedExpenses)),
                    style = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum"),
                    color = BillsAuroraTokens.slate(),
                )
            }

            if (pace.overdueRecurring > 0.0) {
                Text(
                    text = stringResource(R.string.insights_pace_overdue_note, fmt(pace.overdueRecurring)),
                    style = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum"),
                    color = BillsAuroraTokens.slate(),
                )
            }
            if (pace.inferredRecurringPayment) {
                Text(
                    text = stringResource(R.string.insights_pace_match_note),
                    style = MaterialTheme.typography.bodySmall,
                    color = BillsAuroraTokens.slate(),
                )
            }

            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(6.dp)
                    .clip(RoundedCornerShape(3.dp))
                    .background(MaterialTheme.colorScheme.onSurface.copy(alpha = 0.08f))
            ) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth(pct)
                        .fillMaxHeight()
                        .clip(RoundedCornerShape(3.dp))
                        .background(MaterialTheme.colorScheme.primary)
                )
            }
        }
    }
}

private fun formatSignedPercentDelta(pct: Double?): String {
    if (pct == null) return ""
    val nf = NumberFormat.getNumberInstance(CurrencyUtils.localeForDisplay()).apply {
        maximumFractionDigits = 1
        minimumFractionDigits = 0
    }
    val sign = if (pct > 0) "+" else if (pct < 0) "−" else ""
    return " ($sign${nf.format(abs(pct))}%)"
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun PeriodComparisonCard(
    comparison: PeriodComparison,
    currencyCode: String,
    toDate: Boolean,
    privacyMode: Boolean = false,
    modifier: Modifier = Modifier,
) {
    val titleRes = if (toDate) R.string.insights_comparison_title_to_date else R.string.insights_comparison_title
    fun fmt(v: Double) = if (privacyMode) "•••••" else CurrencyUtils.formatAmount(v, currencyCode)
    Box(
        modifier = modifier
            .fillMaxWidth()
            .appGlassCard()
            .padding(16.dp)
    ) {
        if (!comparison.hasPriorData) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                FlowRow(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                    itemVerticalAlignment = Alignment.CenterVertically
                ) {
                    Text(
                        text = stringResource(titleRes),
                        style = BillsAuroraTokens.labelStyle(),
                        modifier = Modifier.padding(end = AppSpacing.xs),
                    )
                    InsightsBadge(
                        text = stringResource(R.string.insights_no_prior_period),
                        backgroundColor = MaterialTheme.colorScheme.surfaceVariant,
                        contentColor = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                Text(
                    text = stringResource(R.string.insights_no_prior_period_hint),
                    style = MaterialTheme.typography.bodySmall,
                    color = BillsAuroraTokens.slate(),
                )
            }
        } else {
            val expDelta = comparison.expenseDelta
            val isExpLess = expDelta < 0
            val isExpMore = expDelta > 0
            val expColor = if (isExpLess) financeIncomeTextColor() else if (isExpMore) financeExpenseTextColor() else MaterialTheme.colorScheme.onSurface
            val expSign = if (isExpMore) "+" else if (isExpLess) "−" else ""
            val expPctStr = formatSignedPercentDelta(comparison.expensePercentageDelta)

            val netDelta = comparison.netDelta
            val netColor = if (netDelta >= 0) financeIncomeTextColor() else financeExpenseTextColor()

            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                FlowRow(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                    itemVerticalAlignment = Alignment.CenterVertically
                ) {
                    Text(
                        text = stringResource(titleRes),
                        style = BillsAuroraTokens.labelStyle(),
                        modifier = Modifier.padding(end = AppSpacing.xs),
                    )
                    InsightsBadge(
                        text = (if (isExpLess) stringResource(R.string.insights_favorable_less)
                        else if (isExpMore) stringResource(R.string.insights_unfavorable_more)
                        else stringResource(R.string.chart_total_label)) + expPctStr,
                        backgroundColor = expColor.copy(alpha = 0.15f),
                        contentColor = expColor,
                    )
                }

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(12.dp)
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = stringResource(R.string.summary_spent),
                            style = MaterialTheme.typography.bodySmall,
                            color = BillsAuroraTokens.slate(),
                        )
                        Spacer(Modifier.height(2.dp))
                        AutoScalingText(
                            text = if (privacyMode) "•••••" else "$expSign${CurrencyUtils.formatAmount(abs(expDelta), currencyCode)}",
                            style = MaterialTheme.typography.titleMedium.copy(
                                fontWeight = FontWeight.Bold,
                                fontFeatureSettings = "tnum",
                                color = expColor,
                            ),
                            minFontSize = 11.sp,
                            textAlign = TextAlign.Start,
                        )
                    }

                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = stringResource(R.string.chart_net_label),
                            style = MaterialTheme.typography.bodySmall,
                            color = BillsAuroraTokens.slate(),
                        )
                        Spacer(Modifier.height(2.dp))
                        AutoScalingText(
                            text = if (privacyMode) "•••••" else "${if (netDelta >= 0) "+" else "−"}${CurrencyUtils.formatAmount(abs(netDelta), currencyCode)}",
                            style = MaterialTheme.typography.titleMedium.copy(
                                fontWeight = FontWeight.Bold,
                                fontFeatureSettings = "tnum",
                                color = netColor,
                            ),
                            minFontSize = 11.sp,
                            textAlign = TextAlign.Start,
                        )
                    }
                }

                Text(
                    text = if (netDelta >= 0) {
                        stringResource(R.string.insights_net_improved, fmt(abs(netDelta)))
                    } else {
                        stringResource(R.string.insights_net_declined, fmt(abs(netDelta)))
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = BillsAuroraTokens.slate(),
                )
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun CategoryMoversCard(
    movers: List<CategoryMover>,
    currencyCode: String,
    toDate: Boolean,
    privacyMode: Boolean = false,
    onCategoryClick: ((String) -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    if (movers.isEmpty()) return
    fun fmt(v: Double) = if (privacyMode) "•••••" else CurrencyUtils.formatAmount(v, currencyCode)

    Box(
        modifier = modifier
            .fillMaxWidth()
            .appGlassCard()
            .padding(16.dp)
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Column {
                Text(
                    text = stringResource(R.string.insights_movers_title),
                    style = BillsAuroraTokens.labelStyle(),
                )
                Spacer(Modifier.height(2.dp))
                Text(
                    text = stringResource(
                        if (toDate) R.string.insights_movers_subtitle_to_date else R.string.insights_movers_subtitle
                    ),
                    style = MaterialTheme.typography.bodySmall,
                    color = BillsAuroraTokens.slate(),
                )
            }

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(MaterialTheme.colorScheme.onSurface.copy(alpha = 0.04f))
            ) {
                movers.forEachIndexed { index, mover ->
                    if (index > 0) {
                        HorizontalDivider(
                            thickness = 0.5.dp,
                            color = appDividerColor(),
                        )
                    }
                    val isDecrease = mover.delta < 0
                    val toneColor = if (isDecrease) financeIncomeTextColor() else financeExpenseTextColor()
                    val sign = if (mover.delta > 0) "+" else "−"
                    val pctStr = formatSignedPercentDelta(mover.percentageDelta)
                    val filterLabel = stringResource(R.string.insights_filter_by_category, mover.categoryName)

                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .then(
                                if (onCategoryClick != null) {
                                    Modifier
                                        .semantics(mergeDescendants = true) {
                                            role = Role.Button
                                            contentDescription = filterLabel
                                        }
                                        .smoothClickable { onCategoryClick(mover.categoryId) }
                                } else Modifier
                            )
                            .padding(horizontal = 14.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp)
                    ) {
                        Box(
                            modifier = Modifier
                                .size(10.dp)
                                .clip(CircleShape)
                                .background(Color(mover.colorInt))
                        )
                        // Name on top, amounts and change below and wrapping as needed: in one
                        // row, two seven-digit amounts and the badge squeezed the name to nothing
                        // and pushed the badge off a 320dp screen.
                        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Text(
                                text = mover.categoryName,
                                style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.SemiBold),
                                color = MaterialTheme.colorScheme.onSurface,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                            FlowRow(
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalArrangement = Arrangement.spacedBy(4.dp),
                                itemVerticalAlignment = Alignment.CenterVertically,
                            ) {
                                Text(
                                    text = "${fmt(mover.priorAmount)} → ${fmt(mover.currentAmount)}",
                                    style = MaterialTheme.typography.bodySmall.copy(
                                        fontFeatureSettings = "tnum"
                                    ),
                                    color = BillsAuroraTokens.slate(),
                                )
                                InsightsBadge(
                                    text = (if (privacyMode) "•••••" else "$sign${CurrencyUtils.formatAmount(abs(mover.delta), currencyCode)}") + pctStr,
                                    backgroundColor = toneColor.copy(alpha = 0.15f),
                                    contentColor = toneColor,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun AllTimeAveragesCard(
    averages: AllTimeAverages,
    currencyCode: String,
    privacyMode: Boolean = false,
    modifier: Modifier = Modifier,
) {
    fun fmt(v: Double) = if (privacyMode) "•••••" else CurrencyUtils.formatAmount(v, currencyCode)
    Box(
        modifier = modifier
            .fillMaxWidth()
            .appGlassCard()
            .padding(16.dp)
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            FlowRow(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalArrangement = Arrangement.spacedBy(6.dp),
                itemVerticalAlignment = Alignment.CenterVertically
            ) {
                Text(
                    text = stringResource(R.string.insights_all_time_averages_title),
                    style = BillsAuroraTokens.labelStyle(),
                    modifier = Modifier.padding(end = AppSpacing.xs),
                )
                InsightsBadge(
                    text = pluralStringResource(R.plurals.insights_across_months, averages.monthsCount, averages.monthsCount),
                    backgroundColor = MaterialTheme.colorScheme.surfaceVariant,
                    contentColor = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }

            StatCardRow(
                stats = listOf(
                    StatValue(
                        stringResource(R.string.insights_avg_monthly_expenses),
                        fmt(averages.averageMonthlyExpenses),
                        financeExpenseTextColor(),
                    ),
                    StatValue(
                        stringResource(R.string.insights_avg_monthly_net),
                        fmt(averages.averageMonthlyNet),
                        if (averages.averageMonthlyNet >= 0) financeIncomeTextColor() else financeExpenseTextColor(),
                    ),
                    StatValue(
                        stringResource(R.string.insights_avg_monthly_income),
                        fmt(averages.averageMonthlyIncome),
                        financeIncomeTextColor(),
                    ),
                ),
                spacing = 8.dp,
            )
        }
    }
}

@Composable
private fun InsightsBadge(
    text: String,
    backgroundColor: Color,
    contentColor: Color,
    modifier: Modifier = Modifier,
) {
    Box(
        modifier = modifier
            .clip(RoundedCornerShape(999.dp))
            .background(backgroundColor)
            .padding(horizontal = 8.dp, vertical = 3.dp),
        contentAlignment = Alignment.Center
    ) {
        Text(
            text = text,
            style = TextStyle(
                fontSize = 11.sp,
                fontWeight = FontWeight.Bold,
                fontFeatureSettings = "tnum",
                color = contentColor
            ),
        )
    }
}
