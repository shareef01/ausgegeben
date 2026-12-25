package com.aus.ausgegeben.ui

import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.*
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.List
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusDirection
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.graphics.graphicsLayer
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.aus.ausgegeben.R
import com.aus.ausgegeben.data.entity.Category
import com.aus.ausgegeben.data.entity.Expense
import com.aus.ausgegeben.data.entity.RecurringTemplate
import com.aus.ausgegeben.ui.components.*
import com.aus.ausgegeben.ui.theme.*
import com.aus.ausgegeben.util.*
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import com.aus.ausgegeben.util.recordListDateRangeMillis
import kotlinx.coroutines.launch

private object RecordAuroraTokens {
    @Composable
    fun slate() = readableSecondaryColor()

    @Composable
    fun hairline() = appDividerColor()

    @Composable
    fun labelStyle() = sectionLabelStyle()
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalFoundationApi::class, ExperimentalLayoutApi::class)
@Composable
fun RecordScreen(
    viewModel: ExpenseViewModel,
    currencyCode: String = "EUR",
    privacyMode: Boolean = false,
    onTogglePrivacyMode: (() -> Unit)? = null,
    dataError: String? = null,
    onRetryDataError: () -> Unit = {},
    onExpenseDeleted: (Expense) -> Unit = {},
    onExpenseDeleteFailed: (String?) -> Unit = {},
    onExpenseClick: (Expense) -> Unit = {},
    onExpenseDuplicated: () -> Unit = {},
    onExpenseDuplicateFailed: (String?) -> Unit = {},
    onAddTransaction: () -> Unit = {},
    /** The signed-in user's recurring templates, for the upcoming-bills card. */
    recurringTemplates: List<RecurringTemplate> = emptyList(),
    modifier: Modifier = Modifier
) {
    val uiState by viewModel.uiState.collectAsStateWithLifecycle()
    val allExpenses by viewModel.pagedExpenses.collectAsStateWithLifecycle(initialValue = emptyList<Expense>())

    // Whether anything is narrowing the list right now (UX-3): used to explain that the day
    // totals follow the rows, while the period summary above does not.
    val filtersActive = uiState.toolbar.searchQuery.isNotBlank() ||
        uiState.toolbar.typeFilter != TransactionTypeFilter.ALL ||
        uiState.toolbar.composite.activeCount > 0
    
    // Performance: Memoize derived calculations
    val dayTotalsByDay = remember(uiState.dayTotalsByDay) { uiState.dayTotalsByDay }
    val categories = remember(uiState.data.categories) { uiState.data.categories }
    val categoryById = remember(categories) { categories.associateBy { it.id } }
    
    val isAmountSort = uiState.toolbar.composite.sort == RecordSort.AMOUNT_ASC ||
        uiState.toolbar.composite.sort == RecordSort.AMOUNT_DESC
    // Performance: Pre-calculate groupings for 120Hz scrolling (date sort groups by day; amount sort stays flat)
    val grouped = remember(allExpenses, isAmountSort) {
        if (isAmountSort) emptyMap()
        else allExpenses.groupBy { localDayStartMillis(it.dateMillis) }
    }
    val sortedDays = remember(grouped, uiState.toolbar.composite.sort) {
        if (uiState.toolbar.composite.sort == RecordSort.DATE_ASC) grouped.keys.sorted()
        else grouped.keys.sortedDescending()
    }
    var expensePendingDelete by remember { mutableStateOf<Expense?>(null) }
    // U-5: days after today get an "upcoming" badge; re-evaluated when the date changes.
    val todayStart by remember { localDayFlow() }.collectAsStateWithLifecycle(initialValue = startOfLocalDayMillis())

    // Date headers follow the UI language, not the currency's home locale. The
    // locale orders the fields ("Mon, Dec 07" / "Mo., 07. Dez."), as on the web.
    val locale = LocalConfiguration.current.locales[0]
    val dateFormat = remember(locale) {
        SimpleDateFormat(android.text.format.DateFormat.getBestDateTimePattern(locale, "EEEddMMM"), locale)
    }
    
    val allTimeLabel = stringResource(R.string.record_period_all_time)
    val coverageNotice = when {
        uiState.toolbar.listPeriod == RecordListPeriod.ALL_TIME.key -> R.string.record_history_unverified
        uiState.dataTruncated -> R.string.record_cache_incomplete
        else -> null
    }
    val listPeriodLabel = remember(uiState.toolbar.listPeriod, allTimeLabel, locale) {
        when (uiState.toolbar.listPeriod) {
            RecordListPeriod.THIS_MONTH.key -> AnalyticsPeriod.THIS_MONTH.displayTitle()
            RecordListPeriod.ALL_TIME.key -> allTimeLabel
            else -> {
                val range = recordListDateRangeMillis(uiState.toolbar.listPeriod)
                if (range != null) {
                    val fmt = SimpleDateFormat("MMMM yyyy", locale)
                    fmt.format(Date(range.first))
                } else {
                    AnalyticsPeriod.THIS_MONTH.displayTitle()
                }
            }
        }
    }

    val haptics = rememberAppHaptics()
    val isWide = isWideScreen()
    val compactHeight = isCompactHeight()
    val listState = rememberLazyListState()
    // Recurring bills due in the next 30 days that have no row yet (web parity), shown while
    // the list is on this month, like the budget bar. Device-local days, as on the web.
    val upcomingBills = remember(recurringTemplates, todayStart) {
        val today = java.time.Instant.ofEpochMilli(todayStart).atZone(java.time.ZoneId.systemDefault()).toLocalDate()
        upcomingRecurringExpenses(recurringTemplates, today.toString(), today.plusDays(30).toString())
    }
    val hasBudgetBar = uiState.toolbar.listPeriod == RecordListPeriod.THIS_MONTH.key && uiState.data.monthlyBudget != null
    val hasBillsCard = uiState.toolbar.listPeriod == RecordListPeriod.THIS_MONTH.key && upcomingBills.count > 0
    val twoPane = compactHeight && isWide
    val toolbarItemIndex = toolbarItemIndexFor(twoPane, hasBudgetBar, hasBillsCard)

    // The single-pane list starts with the title, summary, budget and bills items that the
    // side pane takes over in phone landscape, so the same index is a different row in each
    // layout. On rotation, shift the saved position by those items to keep the same rows.
    var listIsTwoPane by rememberSaveable { mutableStateOf(twoPane) }
    LaunchedEffect(twoPane) {
        if (twoPane == listIsTwoPane) return@LaunchedEffect
        val headerItems = toolbarItemIndexFor(twoPane = false, hasBudgetBar, hasBillsCard)
        val first = listState.firstVisibleItemIndex
        val offset = listState.firstVisibleItemScrollOffset
        when {
            twoPane && first >= headerItems -> listState.scrollToItem(first - headerItems, offset)
            twoPane -> listState.scrollToItem(0)
            first > 0 || offset > 0 -> listState.scrollToItem(first + headerItems, offset)
        }
        listIsTwoPane = twoPane
    }

    var isSearchExpanded by rememberSaveable { mutableStateOf(false) }
    var showFilters by rememberSaveable { mutableStateOf(false) }
    var scrolledForSearch by remember { mutableStateOf(false) }

    LaunchedEffect(isSearchExpanded) {
        if (isSearchExpanded) {
            scrolledForSearch = true
            listState.animateScrollToItem(toolbarItemIndex)
        } else if (scrolledForSearch) {
            scrolledForSearch = false
            if (listState.firstVisibleItemIndex <= toolbarItemIndex) {
                listState.animateScrollToItem(0)
            }
        }
    }

    // Phone landscape (I17): a wide but short window shows the title, summary and budget in a
    // side pane, so the toolbar and the first transactions start at the top of the screen.
    val titleContent: @Composable () -> Unit = {
        ScreenTitle(
            title = stringResource(R.string.nav_record),
            action = {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(AppSpacing.xs),
                ) {
                    if (onTogglePrivacyMode != null) {
                        AppIconButton(
                            onClick = onTogglePrivacyMode,
                            icon = if (privacyMode) Icons.Rounded.VisibilityOff else Icons.Rounded.Visibility,
                            contentDescription = stringResource(
                                if (privacyMode) R.string.privacy_mode_show else R.string.privacy_mode_hide
                            ),
                            tint = if (privacyMode) MaterialTheme.colorScheme.primary else readableSecondaryColor(),
                        )
                    }
                    // The side pane is too narrow for it; the navigation rail has its own add button.
                    if (isWide && !twoPane) {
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
    val heroContent: @Composable () -> Unit = {
        // Rows dated after today are listed but not counted while the period includes today.
        val summaryExpenses = uiState.data.summaryExpenses
        val sequence = remember(summaryExpenses) { summaryExpenses.asSequence() }

        // sumMoney adds in cents: sumOf drifted (64.01 + 0.04 + 35.95 > 100.00), which
        // showed a budget spent exactly to the cent as over budget.
        val expenseTotal = remember(sequence) { sequence.filter { it.isExpense() }.map { it.amount }.sumMoney() }
        val incomeTotal = remember(sequence) { sequence.filter { it.isIncome() }.map { it.amount }.sumMoney() }
        val transferTotal = remember(sequence) { sequence.filter { it.isTransfer() }.map { it.amount }.sumMoney() }
        val net = remember(incomeTotal, expenseTotal) {
            CurrencyUtils.fromMinorUnits(CurrencyUtils.toMinorUnits(incomeTotal) - CurrencyUtils.toMinorUnits(expenseTotal))
        }
        val topPeriodCategory = remember(summaryExpenses, categoryById) {
            val totals = mutableMapOf<String, Long>()
            var totalExpMinor = 0L
            summaryExpenses.forEach { e ->
                if (e.isExpense()) {
                    val m = CurrencyUtils.toMinorUnits(e.amount)
                    totalExpMinor += m
                    totals[e.categoryId] = (totals[e.categoryId] ?: 0L) + m
                }
            }
            val best = totals.maxByOrNull { it.value }
            if (best != null && best.value > 0L && totalExpMinor > 0L) {
                val name = categoryById[best.key]?.name?.takeIf { it.isNotBlank() }
                if (name != null) Triple(best.key, name, best.value to totalExpMinor) else null
            } else null
        }

        FinanceSummaryCard(
            compact = compactHeight && !twoPane,
            expenseTotal = expenseTotal,
            incomeTotal = incomeTotal,
            net = net,
            currencyCode = currencyCode,
            periodLabel = listPeriodLabel,
            transferTotal = transferTotal,
            privacyMode = privacyMode,
            footnote = topPeriodCategory?.let { (catId, name, pair) ->
                {
                    val sharePct = ((pair.first * 100.0) / pair.second).let { kotlin.math.round(it).toInt() }
                    val amtStr = if (privacyMode) "•••••" else CurrencyUtils.formatAmount(CurrencyUtils.fromMinorUnits(pair.first), currencyCode)
                    val label = stringResource(R.string.record_most_spent_on, name)
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(AppRadius.md))
                            .clickable {
                                haptics.light()
                                viewModel.setTypeFilter(TransactionTypeFilter.EXPENSE)
                                viewModel.setCategoryFilter(catId)
                            }
                            .padding(vertical = 6.dp, horizontal = 8.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        Text(
                            text = label,
                            style = MaterialTheme.typography.labelMedium.copy(
                                fontWeight = FontWeight.SemiBold,
                                hyphens = androidx.compose.ui.text.style.Hyphens.Auto,
                            ),
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            textAlign = TextAlign.Center,
                        )
                        AutoScalingText(
                            text = "$amtStr · $sharePct%",
                            style = MaterialTheme.typography.labelSmall.copy(fontFeatureSettings = "tnum"),
                            minFontSize = 9.sp,
                            color = readableSecondaryColor(),
                            textAlign = TextAlign.Center,
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                }
            },
        )
    }
    val billsContent: (@Composable () -> Unit)? =
        if (hasBillsCard) {
            {
                UpcomingBillsCard(
                    bills = upcomingBills,
                    categoryById = categoryById,
                    currencyCode = currencyCode,
                    privacyMode = privacyMode,
                )
            }
        } else null
    val monthlyBudget = uiState.data.monthlyBudget
    val budgetContent: (@Composable () -> Unit)? =
        if (uiState.toolbar.listPeriod == RecordListPeriod.THIS_MONTH.key && monthlyBudget != null) {
            {
                val budget = monthlyBudget
                    val monthSpent = remember(uiState.data.monthExpenses) {
                        uiState.data.monthExpenses.asSequence().filter { it.isExpense() }.map { it.amount }.sumMoney()
                    }
                    // F-05: future-dated current-month expenses are shown separately;
                    // they never move `spent`/the progress bar.
                    val monthUpcoming = remember(uiState.data.monthUpcomingExpenses) {
                        uiState.data.monthUpcomingExpenses.asSequence()
                            .filter { it.isExpense() }
                            .map { it.amount }
                            .sumMoney()
                    }
                    BudgetProgressBar(
                        spent = monthSpent,
                        incomplete = uiState.dataTruncated,
                        budget = budget,
                        currencyCode = currencyCode,
                        upcoming = monthUpcoming,
                        privacyMode = privacyMode,
                    )
            }
        } else null

    // Pillar 1: Ambient Aurora Wrap
    Box(modifier = modifier.fillMaxSize().background(AppAurora.background())) {
        Box(modifier = Modifier.fillMaxSize().background(AppAurora.brush(opacity = if (isAppDarkTheme()) 0.15f else 0.1f, center = Offset(1000f, 0f))))

        // Law: Centered Monolith constraint for large displays
        Row(
            modifier = Modifier
                .fillMaxSize()
                .padding(horizontal = if (twoPane) AppSpacing.md else if (isWide) 32.dp else 0.dp),
            horizontalArrangement = Arrangement.spacedBy(
                if (twoPane) AppSpacing.md else 0.dp,
                Alignment.CenterHorizontally,
            ),
        ) {
            if (twoPane) {
                Column(
                    modifier = Modifier
                        .width(RecordSidePaneWidth)
                        .fillMaxHeight()
                        .verticalScroll(rememberScrollState())
                        .padding(bottom = AppSpacing.lg),
                ) {
                    titleContent()
                    heroContent()
                    budgetContent?.invoke()
                    billsContent?.invoke()
                }
            }
            LazyColumn(
                state = listState,
                modifier = Modifier
                    .weight(1f, fill = twoPane)
                    .fillMaxHeight()
                    .widthIn(max = 800.dp)
                    .imePadding(),
                contentPadding = recordListBottomPadding()
            ) {
                if (!twoPane) {
                    item(key = "title") { titleContent() }
                    item(key = "hero") { heroContent() }
                    budgetContent?.let { content -> item(key = "budget") { content() } }
                    billsContent?.let { content -> item(key = "upcoming-bills") { content() } }
                }

                stickyHeader(key = "toolbar") {
                    val activeFiltersCount = uiState.toolbar.composite.activeCount +
                        (if (uiState.toolbar.typeFilter != TransactionTypeFilter.ALL) 1 else 0) +
                        (if (uiState.toolbar.searchQuery.isNotBlank()) 1 else 0)

                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(AppAurora.background())
                    ) {
                        RecordListToolbar(
                            listPeriod = uiState.toolbar.listPeriod,
                            listPeriodLabel = listPeriodLabel,
                            onListPeriod = viewModel::setListPeriod,
                            typeFilter = uiState.toolbar.typeFilter,
                            onTypeFilter = viewModel::setTypeFilter,
                            searchQuery = uiState.toolbar.searchQuery,
                            onSearchChange = viewModel::setSearchQuery,
                            isSearchExpanded = isSearchExpanded,
                            onSearchToggle = { isSearchExpanded = it },
                            activeFilterCount = activeFiltersCount,
                            onFilterClick = { showFilters = true },
                        )
                        HorizontalDivider(
                            thickness = 0.5.dp,
                            color = RecordAuroraTokens.hairline(),
                        )
                    }
                }

                item(key = "toolbar-spacer") { Spacer(Modifier.height(AppSpacing.xs)) }

                if (coverageNotice != null && !uiState.isLoading && allExpenses.isNotEmpty()) {
                    item(key = "truncated") {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = AppSpacing.md, vertical = AppSpacing.xs)
                                .appGlassCard(shape = RoundedCornerShape(AppRadius.interactive)),
                        ) {
                            Text(
                                text = stringResource(coverageNotice),
                                style = MaterialTheme.typography.bodySmall,
                                color = readableSecondaryColor(),
                                modifier = Modifier.padding(horizontal = AppSpacing.sm, vertical = AppSpacing.xs),
                            )
                        }
                    }
                }

                // UX-3: the period summary above is filter-independent; these day totals follow
                // the rows on screen. Say so while a filter is narrowing the list, so the two
                // numbers can never look like they disagree (web parity).
                if (filtersActive && allExpenses.isNotEmpty() && !uiState.isLoading) {
                    item(key = "totals-filtered") {
                        Text(
                            stringResource(R.string.record_totals_filtered),
                            modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }

                when {
                    uiState.isLoading -> {
                        item(key = "loading") {
                            AppLoadingState()
                        }
                    }
                    dataError != null && allExpenses.isEmpty() -> {
                        item(key = "error") {
                            EmptyStateMessage(
                                icon = Icons.Rounded.CloudOff,
                                title = stringResource(R.string.record_error_title),
                                subtitle = stringResource(R.string.snackbar_data_listener_error),
                                actionLabel = stringResource(R.string.record_error_retry),
                                onAction = onRetryDataError,
                            )
                        }
                    }
                    allExpenses.isNotEmpty() -> {
                    if (isAmountSort) {
                        itemsIndexed(allExpenses, key = { _, item -> item.id }) { index, expense ->
                            Box(modifier = Modifier.padding(horizontal = AppSpacing.md)) {
                                val isFirst = index == 0
                                val isLast = index == allExpenses.lastIndex
                                val shape = when {
                                    isFirst && isLast -> RoundedCornerShape(AppRadius.card)
                                    isFirst -> RoundedCornerShape(topStart = AppRadius.card, topEnd = AppRadius.card)
                                    isLast -> RoundedCornerShape(bottomStart = AppRadius.card, bottomEnd = AppRadius.card)
                                    else -> androidx.compose.ui.graphics.RectangleShape
                                }
                                Column(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .appGlassCard(shape = shape)
                                ) {
                                    val category = categoryById[expense.categoryId]
                                    SwipeableTransactionRow(
                                        expense = expense,
                                        categoryName = category?.name ?: stringResource(R.string.record_unknown_category),
                                        categoryColor = category?.colorInt,
                                        icon = iconForCategory(category?.iconName, category?.name),
                                        currencyCode = currencyCode,
                                        privacyMode = privacyMode,
                                        onClick = { onExpenseClick(expense) },
                                        onDuplicate = {
                                            viewModel.duplicateExpense(expense) { success, error ->
                                                if (success) onExpenseDuplicated() else onExpenseDuplicateFailed(error)
                                            }
                                        },
                                        onDeleteRequest = { expensePendingDelete = expense },
                                    )
                                    if (!isLast) {
                                        HorizontalDivider(
                                            modifier = Modifier.fillMaxWidth(),
                                            thickness = 0.5.dp,
                                            color = RecordAuroraTokens.hairline(),
                                        )
                                    }
                                }
                            }
                        }
                    } else {
                    sortedDays.forEach { dayStart ->
                        val dayExpenses = grouped[dayStart] ?: emptyList()
                        val dateLabel = dateFormat.format(Date(dayExpenses.first().dateMillis))
                        
                        stickyHeader(key = "header-$dayStart") {
                            Box(modifier = Modifier.fillMaxWidth().background(AppAurora.background())) {
                                DateSectionHeader(
                                    dateLabel,
                                    dayTotalsByDay[dayStart] ?: (0.0 to 0.0),
                                    currencyCode,
                                    upcoming = isUpcomingDay(dayExpenses.first().dateMillis, todayStart),
                                    privacyMode = privacyMode,
                                )
                            }
                        }

                        itemsIndexed(dayExpenses, key = { _, item -> item.id }) { index, expense ->
                            Box(modifier = Modifier.padding(horizontal = AppSpacing.md)) {
                                // Draw card background only around the items
                                val isFirst = index == 0
                                val isLast = index == dayExpenses.lastIndex
                                val shape = when {
                                    isFirst && isLast -> RoundedCornerShape(AppRadius.card)
                                    isFirst -> RoundedCornerShape(topStart = AppRadius.card, topEnd = AppRadius.card)
                                    isLast -> RoundedCornerShape(bottomStart = AppRadius.card, bottomEnd = AppRadius.card)
                                    else -> androidx.compose.ui.graphics.RectangleShape
                                }

                                Column(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .appGlassCard(shape = shape)
                                ) {
                                    val category = categoryById[expense.categoryId]
                                    SwipeableTransactionRow(
                                        expense = expense,
                                        categoryName = category?.name ?: stringResource(R.string.record_unknown_category),
                                        categoryColor = category?.colorInt,
                                        icon = iconForCategory(category?.iconName, category?.name),
                                        currencyCode = currencyCode,
                                        privacyMode = privacyMode,
                                        onClick = { onExpenseClick(expense) },
                                        onDuplicate = {
                                            viewModel.duplicateExpense(expense) { success, error ->
                                                if (success) onExpenseDuplicated() else onExpenseDuplicateFailed(error)
                                            }
                                        },
                                        onDeleteRequest = { expensePendingDelete = expense },
                                    )
                                    if (!isLast) {
                                        HorizontalDivider(
                                            modifier = Modifier.fillMaxWidth(),
                                            thickness = 0.5.dp,
                                            color = RecordAuroraTokens.hairline(),
                                        )
                                    }
                                }
                            }
                        }
                        
                        item(key = "spacer-$dayStart") { Spacer(Modifier.height(8.dp)) }
                    }
                    }
                    }
                    else -> {
                    val isSearching = uiState.toolbar.searchQuery.isNotBlank()
                    val hasActiveFilters = uiState.toolbar.typeFilter != TransactionTypeFilter.ALL ||
                        uiState.toolbar.composite.activeCount > 0 ||
                        uiState.toolbar.listPeriod != RecordListPeriod.THIS_MONTH.key
                    val isConstrained = isSearching || hasActiveFilters
                    item(key = "empty") {
                        EmptyStateMessage(
                            icon = if (isConstrained) Icons.Rounded.SearchOff else Icons.AutoMirrored.Rounded.List,
                            title = stringResource(
                                coverageNotice ?: if (isConstrained) R.string.record_no_matches_title else R.string.record_empty_title
                            ),
                            subtitle = stringResource(
                                if (isConstrained) R.string.record_no_matches_subtitle else R.string.record_empty_subtitle
                            ),
                            hint = if (isConstrained) null else stringResource(R.string.record_gesture_hints),
                            actionLabel = stringResource(
                                when {
                                    isSearching -> R.string.record_clear_filters
                                    hasActiveFilters -> R.string.record_clear_filters
                                    else -> R.string.record_empty_action
                                }
                            ),
                            onAction = if (isConstrained) ({ viewModel.clearFilters() }) else onAddTransaction,
                        )
                    }
                    }
                }
            }
        }
    }

    if (showFilters) {
        val filterSheetState = rememberFullSheetState()
        val filterFocusManager = LocalFocusManager.current
        ModalBottomSheet(
            onDismissRequest = { showFilters = false },
            sheetState = filterSheetState,
            containerColor = appSheetContainerColor(),
            scrimColor = appSheetScrimColor(),
            contentWindowInsets = { appSheetWindowInsets() },
            shape = AppSheetShape,
            dragHandle = { AppSheetDragHandle() },
        ) {
            val filter = uiState.toolbar.composite
            val eligibleCats = remember(categories, uiState.toolbar.typeFilter) {
                categories.filter {
                    it.id != "0" && (uiState.toolbar.typeFilter == TransactionTypeFilter.ALL ||
                        it.transactionType == uiState.toolbar.typeFilter.name.lowercase(Locale.ROOT))
                }
            }
            LazyColumn(
                modifier = Modifier
                    .fillMaxWidth()
                    .sheetImeAndNavBarPadding()
                    .padding(horizontal = AppSpacing.base),
                verticalArrangement = Arrangement.spacedBy(AppSpacing.sm),
            ) {
                item(key = "filter-header") {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = stringResource(R.string.record_filters),
                            style = MaterialTheme.typography.titleLarge.copy(fontWeight = FontWeight.Bold),
                            color = MaterialTheme.colorScheme.onSurface,
                        )
                        AppTextButton(
                            onClick = viewModel::clearFilters,
                            text = stringResource(R.string.record_clear_filters),
                            contentColor = MaterialTheme.colorScheme.primary,
                        )
                    }
                }
                if (eligibleCats.isNotEmpty()) {
                    item(key = "filter-cats-title") {
                        Text(stringResource(R.string.record_category_filter), style = sectionLabelStyle())
                    }
                    item(key = "filter-cats-chips") {
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            eligibleCats.forEach { cat ->
                                FilterChip(
                                    selected = cat.id in filter.categoryIds,
                                    onClick = { viewModel.toggleCategory(cat.id) },
                                    label = { Text(cat.name) },
                                )
                            }
                        }
                    }
                }
                item(key = "filter-min") {
                    OutlinedTextField(
                        value = filter.minInput,
                        onValueChange = viewModel::setMinAmount,
                        modifier = Modifier.fillMaxWidth(),
                        label = { Text(stringResource(R.string.record_min_amount)) },
                        singleLine = true,
                        isError = filter.bounds() == null,
                        colors = appTextFieldColors(),
                        shape = RoundedCornerShape(AppRadius.interactive),
                        keyboardOptions = KeyboardOptions(
                            keyboardType = androidx.compose.ui.text.input.KeyboardType.Decimal,
                            imeAction = ImeAction.Next,
                        ),
                        keyboardActions = KeyboardActions(
                            onNext = { filterFocusManager.moveFocus(FocusDirection.Down) },
                        ),
                    )
                }
                item(key = "filter-max") {
                    OutlinedTextField(
                        value = filter.maxInput,
                        onValueChange = viewModel::setMaxAmount,
                        modifier = Modifier.fillMaxWidth(),
                        label = { Text(stringResource(R.string.record_max_amount)) },
                        singleLine = true,
                        isError = filter.bounds() == null,
                        colors = appTextFieldColors(),
                        shape = RoundedCornerShape(AppRadius.interactive),
                        keyboardOptions = KeyboardOptions(
                            keyboardType = androidx.compose.ui.text.input.KeyboardType.Decimal,
                            imeAction = ImeAction.Done,
                        ),
                        keyboardActions = KeyboardActions(
                            onDone = { filterFocusManager.clearFocus() },
                        ),
                    )
                }
                if (filter.bounds() == null) {
                    item(key = "filter-amount-err") {
                        Text(stringResource(R.string.record_amount_error), color = financeExpenseTextColor(), style = MaterialTheme.typography.bodySmall)
                    }
                }
                item(key = "filter-sort-title") {
                    Text(stringResource(R.string.record_sort), style = sectionLabelStyle())
                }
                item(key = "filter-sort-chips") {
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        RecordSort.entries.forEach { sort ->
                            val label = when (sort) {
                                RecordSort.DATE_DESC -> R.string.record_sort_newest
                                RecordSort.DATE_ASC -> R.string.record_sort_oldest
                                RecordSort.AMOUNT_DESC -> R.string.record_sort_highest
                                RecordSort.AMOUNT_ASC -> R.string.record_sort_lowest
                            }
                            FilterChip(
                                selected = filter.sort == sort,
                                onClick = { viewModel.setSort(sort) },
                                label = { Text(stringResource(label)) },
                            )
                        }
                    }
                }
                item(key = "filter-spacer") { Spacer(Modifier.height(24.dp)) }
            }
        }
    }

    if (expensePendingDelete != null) {
        AppDestructiveConfirmDialog(
            onDismissRequest = { expensePendingDelete = null },
            title = {
                Text(
                    stringResource(R.string.record_delete_title),
                    style = MaterialTheme.typography.titleMedium,
                )
            },
            text = {
                AppDialogBodyText(stringResource(R.string.record_delete_message))
            },
            confirmLabel = stringResource(R.string.record_delete_confirm),
            dismissLabel = stringResource(R.string.record_delete_cancel),
            onConfirm = {
                expensePendingDelete?.let {
                    if (viewModel.softDelete(it)) {
                        onExpenseDeleted(it)
                    } else {
                        onExpenseDeleteFailed(null)
                    }
                }
                expensePendingDelete = null
            },
        )
    }
}

@Composable
private fun RecordListToolbar(
    listPeriod: String,
    listPeriodLabel: String,
    onListPeriod: (String) -> Unit,
    typeFilter: TransactionTypeFilter,
    onTypeFilter: (TransactionTypeFilter) -> Unit,
    searchQuery: String,
    onSearchChange: (String) -> Unit,
    isSearchExpanded: Boolean,
    onSearchToggle: (Boolean) -> Unit,
    activeFilterCount: Int,
    onFilterClick: () -> Unit,
) {
    val context = LocalContext.current
    val searchLabel = stringResource(R.string.record_search)
    val monthPickerLabel = stringResource(R.string.record_pick_month)
    val typeFilterLabels = TransactionTypeFilter.entries.map { it.localizedLabel(context) }
    val typeFilterTints = TransactionTypeFilter.entries.map { type ->
        when (type) {
            TransactionTypeFilter.ALL -> null
            TransactionTypeFilter.EXPENSE -> financeExpenseTextColor()
            TransactionTypeFilter.INCOME -> financeIncomeTextColor()
            TransactionTypeFilter.TRANSFER -> financeTransferColor()
        }
    }
    val typeFilterIcons = remember {
        listOf(
            Icons.AutoMirrored.Rounded.List,
            Icons.Rounded.ArrowDownward,
            Icons.Rounded.ArrowUpward,
            Icons.Rounded.SwapHoriz,
        )
    }
    val isMonthPeriod = listPeriod.startsWith("month:")
    var showMonthSheet by remember { mutableStateOf(false) }
    val localeKey = LocalConfiguration.current.locales[0]
    val dayKeyForPicker by remember { localDayFlow() }.collectAsStateWithLifecycle(initialValue = startOfLocalDayMillis())
    val monthPickerOptions = remember(localeKey, dayKeyForPicker) { analyticsPeriodOptions(monthsBack = 14) }
    val currentMonthKey = monthPickerOptions.firstOrNull { it.storageKey != "all_time" }?.storageKey

    if (showMonthSheet) {
        PeriodPickerSheet(
            options = monthPickerOptions,
            selectedKey = if (listPeriod == RecordListPeriod.THIS_MONTH.key) currentMonthKey ?: listPeriod else listPeriod,
            onSelected = { option ->
                onListPeriod(
                    if (option.storageKey == currentMonthKey) RecordListPeriod.THIS_MONTH.key
                    else option.storageKey,
                )
            },
            onDismiss = { showMonthSheet = false },
        )
    }

    val searchButton: @Composable () -> Unit = {
        AppIconButton(
            onClick = { onSearchToggle(true) },
            icon = Icons.Rounded.Search,
            contentDescription = searchLabel,
            tint = if (searchQuery.isNotBlank()) MaterialTheme.colorScheme.primary else readableSecondaryColor(),
        )
    }

    BoxWithConstraints(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = AppSpacing.md, vertical = AppSpacing.xs)
            .appGlassCard(RoundedCornerShape(AppRadius.card))
            .padding(AppSpacing.xs),
    ) {
        val actionSize = 48.dp
        val gap = AppSpacing.xs
        // The two action buttons can share the type row only if all its segments retain 48dp.
        val typeControlWidth = actionSize * typeFilterLabels.size + 4.dp
        val searchBesideTypes = maxWidth >= typeControlWidth + (actionSize + gap) * 2

        Column(verticalArrangement = Arrangement.spacedBy(gap)) {
            if (isSearchExpanded) {
                RecordSearchField(
                    query = searchQuery,
                    onQueryChange = onSearchChange,
                    onClose = {
                        onSearchChange("")
                        onSearchToggle(false)
                    },
                )
            } else {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(gap),
                ) {
                    if (isMonthPeriod) {
                        Row(
                            modifier = Modifier
                                .weight(1f)
                                .clip(RoundedCornerShape(AppRadius.interactive))
                                .background(MaterialTheme.colorScheme.onSurface.copy(alpha = 0.05f))
                                .padding(start = AppSpacing.sm),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                text = listPeriodLabel,
                                modifier = Modifier.weight(1f),
                                style = MaterialTheme.typography.labelMedium,
                            )
                            AppIconButton(
                                onClick = { onListPeriod(RecordListPeriod.THIS_MONTH.key) },
                                icon = Icons.Rounded.Close,
                                contentDescription = stringResource(R.string.record_clear_month_filter),
                                tint = readableSecondaryColor(),
                            )
                        }
                    } else {
                        IosSegmentedControl(
                            options = listOf(
                                stringResource(R.string.record_period_this_month),
                                stringResource(R.string.record_period_all_time),
                            ),
                            selectedIndex = if (listPeriod == RecordListPeriod.ALL_TIME.key) 1 else 0,
                            onSelected = { index ->
                                onListPeriod(
                                    if (index == 0) RecordListPeriod.THIS_MONTH.key else RecordListPeriod.ALL_TIME.key,
                                )
                            },
                            modifier = Modifier.weight(1f),
                        )
                    }

                    AppIconButton(
                        onClick = { showMonthSheet = true },
                        icon = Icons.Rounded.CalendarMonth,
                        contentDescription = monthPickerLabel,
                        tint = if (isMonthPeriod) MaterialTheme.colorScheme.primary else readableSecondaryColor(),
                    )
                    if (!searchBesideTypes) searchButton()
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(gap),
            ) {
                IosSegmentedControl(
                    options = typeFilterLabels,
                    selectedIndex = typeFilter.ordinal,
                    onSelected = { index -> onTypeFilter(TransactionTypeFilter.entries[index]) },
                    icons = typeFilterIcons,
                    accent = typeFilterTints[typeFilter.ordinal],
                    iconTints = typeFilterTints,
                    modifier = Modifier.weight(1f),
                )
                IconButton(onClick = onFilterClick, modifier = Modifier.size(actionSize)) {
                    BadgedBox(
                        badge = {
                            if (activeFilterCount > 0) {
                                Badge {
                                    Text(activeFilterCount.toString())
                                }
                            }
                        },
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Tune,
                            contentDescription = stringResource(R.string.record_filters),
                            tint = if (activeFilterCount > 0) MaterialTheme.colorScheme.primary else readableSecondaryColor(),
                            modifier = Modifier.size(AppIconSize.md),
                        )
                    }
                }
                if (searchBesideTypes && !isSearchExpanded) searchButton()
            }
        }
    }
}

@Composable
private fun RecordSearchField(
    query: String,
    onQueryChange: (String) -> Unit,
    onClose: () -> Unit,
) {
    val searchLabel = stringResource(R.string.record_search)
    val focusManager = LocalFocusManager.current
    val focusRequester = remember { FocusRequester() }

    LaunchedEffect(focusRequester) {
        focusRequester.requestFocus()
    }

    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(AppSpacing.xxs),
    ) {
        Row(
            modifier = Modifier
                .weight(1f)
                .heightIn(min = 48.dp)
                .clip(RoundedCornerShape(AppRadius.interactive))
                .background(MaterialTheme.colorScheme.onSurface.copy(alpha = 0.05f))
                .padding(start = AppSpacing.sm, end = if (query.isEmpty()) AppSpacing.sm else 0.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(AppSpacing.xs),
        ) {
            Icon(
                imageVector = Icons.Rounded.Search,
                contentDescription = null,
                tint = readableSecondaryColor(),
                modifier = Modifier.size(AppIconSize.sm),
            )
            val queryField = rememberSyncedTextField(query, onQueryChange)
            val searchPlaceholder = stringResource(R.string.record_search_placeholder)
            val placeholderColor = readableSecondaryColor()
            BasicTextField(
                state = queryField.state,
                inputTransformation = queryField.inputTransformation,
                modifier = Modifier
                    .weight(1f)
                    .focusRequester(focusRequester)
                    .semantics { contentDescription = searchLabel },
                lineLimits = TextFieldLineLimits.SingleLine,
                textStyle = MaterialTheme.typography.bodyMedium.copy(color = MaterialTheme.colorScheme.onSurface),
                cursorBrush = SolidColor(MaterialTheme.colorScheme.primary),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                onKeyboardAction = { focusManager.clearFocus() },
                decorator = { input ->
                    Box {
                        if (queryField.state.text.isEmpty()) {
                            Text(
                                text = searchPlaceholder,
                                style = MaterialTheme.typography.bodyMedium,
                                color = placeholderColor,
                            )
                        }
                        input()
                    }
                },
            )
            if (query.isNotEmpty()) {
                AppIconButton(
                    onClick = { onQueryChange("") },
                    icon = Icons.Rounded.Close,
                    contentDescription = stringResource(R.string.record_clear_search),
                    tint = readableSecondaryColor(),
                )
            }
        }

        TextButton(onClick = onClose, modifier = Modifier.heightIn(min = 48.dp)) {
            Text(stringResource(R.string.action_cancel))
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun DateSectionHeader(
    date: String,
    dayTotals: Pair<Double, Double>,
    currencyCode: String,
    upcoming: Boolean = false,
    privacyMode: Boolean = false,
    modifier: Modifier = Modifier
) {
    val incomeColor = financeIncomeTextColor()
    val expenseColor = financeExpenseTextColor()
    Box(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 4.dp)
            .appGlassCard(shape = RoundedCornerShape(AppRadius.md))
            .padding(horizontal = 14.dp, vertical = 10.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            // Anchor point
            Box(
                modifier = Modifier
                    .size(4.dp)
                    .background(MaterialTheme.colorScheme.primary, CircleShape)
            )
            Spacer(Modifier.width(8.dp))

            // Big day totals drop under the date instead of squeezing it to nothing.
            NameAmountLayout(
                modifier = Modifier.weight(1f),
                name = {
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(AppSpacing.sm),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                        itemVerticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            // Sentence case, matching the web day header (.txn-day-header__label).
                            text = date,
                            style = RecordAuroraTokens.labelStyle(),
                        )
                        if (upcoming) UpcomingBadge()
                    }
                },
                amount = { DayTotals(dayTotals, currencyCode, incomeColor, expenseColor, privacyMode) },
            )
        }
    }
}

/** U-5: marks a day after today. Mirrors web `.txn-day-header__badge`. */
@Composable
private fun UpcomingBadge() {
    val color = MaterialTheme.colorScheme.onSurfaceVariant
    Text(
        text = stringResource(R.string.record_upcoming),
        style = MaterialTheme.typography.labelMedium,
        color = color,
        modifier = Modifier
            .border(1.dp, color.copy(alpha = 0.55f), RoundedCornerShape(50))
            .padding(horizontal = 8.dp, vertical = 2.dp),
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun DayTotals(
    dayTotals: Pair<Double, Double>,
    currencyCode: String,
    incomeColor: Color,
    expenseColor: Color,
    privacyMode: Boolean = false,
) {
    FlowRow(
        horizontalArrangement = Arrangement.spacedBy(AppSpacing.sm, Alignment.End),
        itemVerticalAlignment = Alignment.CenterVertically,
    ) {
        val (dayIncome, dayExpense) = dayTotals
        if (dayIncome > 0) {
            val incomeFormatted = if (privacyMode) "•••••" else "+${CurrencyUtils.formatAmount(dayIncome, currencyCode)}"
            val incomeLabel = stringResource(R.string.filter_income)
            AutoScalingText(
                text = incomeFormatted,
                style = MaterialTheme.typography.labelLarge.copy(
                    fontFeatureSettings = "tnum",
                ),
                minFontSize = 8.sp,
                color = incomeColor,
                textAlign = TextAlign.End,
                modifier = Modifier.semantics {
                    contentDescription = "$incomeLabel: $incomeFormatted"
                }
            )
        }
        if (dayExpense > 0) {
            val expenseFormatted = if (privacyMode) "•••••" else "−${CurrencyUtils.formatAmount(dayExpense, currencyCode)}"
            val expenseLabel = stringResource(R.string.filter_expense)
            AutoScalingText(
                text = expenseFormatted,
                style = MaterialTheme.typography.labelLarge.copy(
                    fontFeatureSettings = "tnum",
                ),
                minFontSize = 8.sp,
                color = expenseColor,
                textAlign = TextAlign.End,
                modifier = Modifier.semantics {
                    contentDescription = "$expenseLabel: $expenseFormatted"
                }
            )
        }
    }
}

/**
 * Tap edits, the trailing "more" button opens a menu (edit, duplicate, delete), and long
 * press opens that same menu. Long press used to duplicate straight away: a hidden
 * gesture with an immediate side effect, and the only way a sighted touch user could
 * duplicate. Swipes stay as accelerators; delete always goes through [onDeleteRequest],
 * which asks for confirmation.
 */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalFoundationApi::class)
@Composable
internal fun SwipeableTransactionRow(
    expense: Expense,
    categoryName: String,
    categoryColor: Int?,
    icon: ImageVector,
    currencyCode: String,
    privacyMode: Boolean = false,
    onClick: () -> Unit,
    onDuplicate: () -> Unit,
    onDeleteRequest: () -> Unit
) {
    val incomeColor = financeIncomeColor()
    val expenseColor = financeExpenseColor()
    val haptics = rememberAppHaptics()
    val deleteColor = financeExpenseColor()
    val editSwipeColor = MaterialTheme.colorScheme.primary
    var menuOpen by remember { mutableStateOf(false) }

    val dismissState = rememberSwipeToDismissBoxState(
        positionalThreshold = { totalDistance -> totalDistance * 0.42f }
    )
    val swipeScope = rememberCoroutineScope()

    SwipeToDismissBox(
        state = dismissState,
        enableDismissFromStartToEnd = true, // Law: Enable Swipe-to-Edit
        // A swipe past the threshold is an action, not a dismissal: run it and bring the row
        // back. (The deprecated confirmValueChange veto did the same without the row leaving.)
        onDismiss = { direction ->
            when (direction) {
                SwipeToDismissBoxValue.EndToStart -> {
                    onDeleteRequest()
                    haptics.medium()
                }
                SwipeToDismissBoxValue.StartToEnd -> {
                    onClick()
                    haptics.light()
                }
                SwipeToDismissBoxValue.Settled -> Unit
            }
            swipeScope.launch { dismissState.reset() }
        },
        backgroundContent = {
            val direction = dismissState.dismissDirection
            val swipeFraction = dismissState.progress.coerceIn(0f, 1f)
            val isSwiping = dismissState.currentValue != SwipeToDismissBoxValue.Settled ||
                dismissState.targetValue != SwipeToDismissBoxValue.Settled ||
                swipeFraction > 0.05f

            if (isSwiping) {
                when (direction) {
                    SwipeToDismissBoxValue.EndToStart -> {
                        Box(
                            Modifier
                                .fillMaxSize()
                                .background(deleteColor.copy(alpha = swipeFraction))
                                .padding(horizontal = 24.dp),
                            contentAlignment = Alignment.CenterEnd
                        ) {
                            val iconScale by animateFloatAsState(
                                targetValue = if (swipeFraction > 0.5f) 1.2f else 1.0f,
                                animationSpec = spring(dampingRatio = 0.5f, stiffness = Spring.StiffnessMedium),
                                label = "deleteIconScale"
                            )
                            Icon(
                                Icons.Rounded.Delete,
                                null,
                                tint = contrastColorOn(deleteColor).copy(alpha = swipeFraction.coerceAtLeast(0.35f)),
                                modifier = Modifier
                                    .size(24.dp)
                                    .graphicsLayer {
                                        scaleX = iconScale
                                        scaleY = iconScale
                                    },
                            )
                        }
                    }
                    SwipeToDismissBoxValue.StartToEnd -> {
                        Box(
                            Modifier
                                .fillMaxSize()
                                .background(editSwipeColor.copy(alpha = swipeFraction))
                                .padding(horizontal = 24.dp),
                            contentAlignment = Alignment.CenterStart
                        ) {
                            val iconScale by animateFloatAsState(
                                targetValue = if (swipeFraction > 0.5f) 1.2f else 1.0f,
                                animationSpec = spring(dampingRatio = 0.5f, stiffness = Spring.StiffnessMedium),
                                label = "editIconScale"
                            )
                            Icon(
                                Icons.Rounded.Edit,
                                null,
                                tint = contrastColorOn(editSwipeColor).copy(alpha = swipeFraction.coerceAtLeast(0.35f)),
                                modifier = Modifier
                                    .size(24.dp)
                                    .graphicsLayer {
                                        scaleX = iconScale
                                        scaleY = iconScale
                                    },
                            )
                        }
                    }
                    else -> {}
                }
            }
        }
    ) {
        // Pillar 2: The Foreground Layer (The Data)
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .animateContentSize(animationSpec = spring(stiffness = Spring.StiffnessMediumLow))
                .background(Color.Transparent)
                .combinedClickable(
                    onClick = {
                        haptics.light()
                        onClick()
                    },
                    onLongClick = {
                        haptics.medium()
                        menuOpen = true
                    },
                )
        ) {
            TransactionRow(
                expense,
                categoryName,
                categoryColor,
                icon,
                currencyCode,
                incomeColor,
                expenseColor,
                privacyMode = privacyMode,
                onDeleteAction = onDeleteRequest,
                onDuplicateAction = onDuplicate,
                trailing = { rowDescription ->
                    TransactionRowMenu(
                        rowDescription = rowDescription,
                        expanded = menuOpen,
                        onExpandedChange = { menuOpen = it },
                        onEdit = onClick,
                        onDuplicate = onDuplicate,
                        onDelete = onDeleteRequest,
                    )
                },
            )
        }
    }
}

@Composable
private fun TransactionRowMenu(
    rowDescription: String,
    expanded: Boolean,
    onExpandedChange: (Boolean) -> Unit,
    onEdit: () -> Unit,
    onDuplicate: () -> Unit,
    onDelete: () -> Unit,
) {
    val deleteColor = financeExpenseTextColor()
    Box {
        AppIconButton(
            onClick = { onExpandedChange(true) },
            icon = Icons.Rounded.MoreVert,
            contentDescription = stringResource(R.string.record_row_actions_for, rowDescription),
            tint = RecordAuroraTokens.slate(),
        )
        DropdownMenu(
            expanded = expanded,
            onDismissRequest = { onExpandedChange(false) },
        ) {
            DropdownMenuItem(
                text = { Text(stringResource(R.string.action_edit)) },
                leadingIcon = { Icon(Icons.Rounded.Edit, contentDescription = null) },
                onClick = {
                    onExpandedChange(false)
                    onEdit()
                },
            )
            DropdownMenuItem(
                text = { Text(stringResource(R.string.a11y_action_duplicate)) },
                leadingIcon = { Icon(Icons.Rounded.ContentCopy, contentDescription = null) },
                onClick = {
                    onExpandedChange(false)
                    onDuplicate()
                },
            )
            HorizontalDivider()
            DropdownMenuItem(
                text = { Text(stringResource(R.string.a11y_action_delete), color = deleteColor) },
                leadingIcon = { Icon(Icons.Rounded.Delete, contentDescription = null, tint = deleteColor) },
                onClick = {
                    onExpandedChange(false)
                    onDelete()
                },
            )
        }
    }
}

/**
 * Category name (with note) beside the amount when both fit; otherwise the amount drops
 * under the name, end-aligned. A very large amount at 320dp or a big font scale would
 * otherwise squeeze the name to zero width.
 */
@Composable
internal fun NameAmountLayout(
    name: @Composable () -> Unit,
    amount: @Composable () -> Unit,
    modifier: Modifier = Modifier,
) {
    Layout(contents = listOf(name, amount), modifier = modifier) { (nameMeasurables, amountMeasurables), constraints ->
        val gap = 8.dp.roundToPx()
        val minNameWidth = 96.dp.roundToPx()
        val loose = constraints.copy(minWidth = 0, minHeight = 0)
        val amount = amountMeasurables.first().measure(loose)
        // Intrinsic measurement can pass an unbounded width. Preserve that constraint
        // when measuring the name and report the natural width of both children.
        val availableNameWidth = if (constraints.hasBoundedWidth) {
            constraints.maxWidth - amount.width - gap
        } else {
            constraints.maxWidth
        }
        if (availableNameWidth >= minNameWidth) {
            val name = nameMeasurables.first().measure(loose.copy(maxWidth = availableNameWidth))
            val width = if (constraints.hasBoundedWidth) {
                constraints.maxWidth
            } else {
                maxOf(constraints.minWidth, name.width + gap + amount.width)
            }
            val height = maxOf(name.height, amount.height).coerceAtLeast(constraints.minHeight)
            layout(width, height) {
                name.placeRelative(0, (height - name.height) / 2)
                amount.placeRelative(width - amount.width, (height - amount.height) / 2)
            }
        } else {
            val width = constraints.maxWidth
            val name = nameMeasurables.first().measure(loose)
            val height = (name.height + amount.height).coerceAtLeast(constraints.minHeight)
            layout(width, height) {
                name.placeRelative(0, 0)
                amount.placeRelative(width - amount.width, name.height)
            }
        }
    }
}

@Composable
fun TransactionRow(
    expense: Expense,
    categoryName: String,
    categoryColor: Int?,
    icon: ImageVector,
    currencyCode: String,
    incomeColor: Color,
    expenseColor: Color,
    privacyMode: Boolean = false,
    onDeleteAction: (() -> Unit)? = null,
    onDuplicateAction: (() -> Unit)? = null,
    trailing: (@Composable (rowDescription: String) -> Unit)? = null,
) {
    val isIncome = expense.isIncome()
    val isTransfer = expense.isTransfer()
    val transferColor = financeTransferColor()
    
    // The amount is ink; [incomeColor] stays the fill for the income badge below.
    val amountColor = when {
        isIncome -> financeIncomeTextColor()
        isTransfer -> transferColor
        else -> MaterialTheme.colorScheme.onSurface
    }
    
    val indicatorColor = categoryColor?.let { colorIntToCompose(it) }
        ?: if (isTransfer) transferColor else MaterialTheme.colorScheme.onSurface

    val rowDescription = stringResource(
        if (isIncome) R.string.desc_income_row else if (isTransfer) R.string.desc_transfer_row else R.string.desc_expense_row,
        categoryName,
        CurrencyUtils.formatAmount(expense.amount, currencyCode),
        if (expense.note.isNotBlank()) expense.note else ""
    )
    val deleteActionLabel = stringResource(R.string.a11y_action_delete)
    val duplicateActionLabel = stringResource(R.string.a11y_action_duplicate)

    // Law 2: Ironclad Transaction Row Alignments
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .height(IntrinsicSize.Min) // Pillar 4: Consistent vertical metrics
            .semantics {
                contentDescription = rowDescription
                if (onDeleteAction != null && onDuplicateAction != null) {
                    customActions = listOf(
                        CustomAccessibilityAction(deleteActionLabel) {
                            onDeleteAction()
                            true
                        },
                        CustomAccessibilityAction(duplicateActionLabel) {
                            onDuplicateAction()
                            true
                        },
                    )
                }
            },
        verticalAlignment = Alignment.CenterVertically,
    ) {
        // Law 6: Category Spine
        Box(
            modifier = Modifier
                .width(3.dp)
                .fillMaxHeight()
                .padding(vertical = 12.dp)
                .clip(CircleShape)
                .background(indicatorColor.copy(alpha = 0.65f))
        )

        Spacer(Modifier.width(12.dp))

        // [Icon Box with Directional Overlay]
        Box(
            modifier = Modifier.padding(vertical = 16.dp),
            contentAlignment = Alignment.BottomEnd
        ) {
            Box(
                modifier = Modifier
                    .size(44.dp)
                    .appGlassCard(CircleShape),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = if (isTransfer) Icons.Rounded.SwapHoriz else icon,
                    contentDescription = null,
                    tint = indicatorColor,
                    modifier = Modifier.size(20.dp),
                )
            }
            
            if (isTransfer) {
                val badgeFill = transferColor.copy(alpha = 0.9f)
                Box(
                    modifier = Modifier
                        .size(16.dp)
                        .clip(CircleShape)
                        .background(MaterialTheme.colorScheme.background)
                        .padding(1.5.dp)
                        .clip(CircleShape)
                        .background(badgeFill),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = Icons.Rounded.SwapHoriz,
                        contentDescription = null,
                        tint = contrastColorOn(badgeFill),
                        modifier = Modifier.size(10.dp),
                    )
                }
            } else {
                val badgeFill = if (isIncome) incomeColor else expenseColor
                Box(
                    modifier = Modifier
                        .size(16.dp)
                        .clip(CircleShape)
                        .background(MaterialTheme.colorScheme.background)
                        .padding(1.5.dp)
                        .clip(CircleShape)
                        .background(badgeFill),
                    contentAlignment = Alignment.Center
                ) {
                    Icon(
                        imageVector = if (isIncome) Icons.Rounded.ArrowUpward else Icons.Rounded.ArrowDownward,
                        contentDescription = null,
                        tint = contrastColorOn(badgeFill),
                        modifier = Modifier.size(10.dp)
                    )
                }
            }
        }
        
        Spacer(modifier = Modifier.width(12.dp))
        
        // [Category/Note beside the amount, or the amount under them when space runs out]
        NameAmountLayout(
            modifier = Modifier
                .weight(1f)
                .padding(vertical = 16.dp),
            name = {
                Column {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            text = categoryName,
                            style = MaterialTheme.typography.bodyLarge.copy(fontWeight = FontWeight.Medium),
                            color = MaterialTheme.colorScheme.onSurface,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f, fill = false),
                        )
                        if (expense.hasPendingWrites) {
                            Text(
                                text = stringResource(R.string.record_pending_sync),
                                style = MaterialTheme.typography.labelSmall,
                                color = financeWarningTextColor(),
                                maxLines = 1,
                                modifier = Modifier
                                    .border(1.dp, financeWarningTextColor().copy(alpha = 0.4f), RoundedCornerShape(50))
                                    .padding(horizontal = 6.dp, vertical = 1.dp),
                            )
                        }
                    }
                    if (expense.note.isNotBlank()) {
                        Text(
                            text = expense.note,
                            style = MaterialTheme.typography.labelMedium,
                            color = RecordAuroraTokens.slate(),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                }
            },
            amount = {
                AutoScalingText(
                    text = if (privacyMode) {
                        "•••••"
                    } else {
                        when {
                            isIncome -> "+" + CurrencyUtils.formatAmount(expense.amount, currencyCode)
                            isTransfer -> CurrencyUtils.formatAmount(expense.amount, currencyCode)
                            else -> "−" + CurrencyUtils.formatAmount(expense.amount, currencyCode)
                        }
                    },
                    style = TextStyle(
                        fontSize = 15.sp,
                        fontWeight = FontWeight.Bold,
                        fontFeatureSettings = "tnum",
                    ),
                    minFontSize = 8.sp,
                    color = amountColor,
                    textAlign = TextAlign.End,
                )
            },
        )

        if (trailing != null) {
            Spacer(Modifier.width(4.dp))
            trailing(rowDescription)
            Spacer(Modifier.width(2.dp))
        } else {
            Spacer(Modifier.width(14.dp))
        }
    }
}

/** Width of the summary pane beside the list in phone landscape (I17). */
private val RecordSidePaneWidth = 320.dp

/**
 * Index of the toolbar in the Record list: after the title and summary, then the optional
 * budget bar and bills card. In the two-pane layout those sit in the side pane instead.
 */
private fun toolbarItemIndexFor(twoPane: Boolean, hasBudgetBar: Boolean, hasBillsCard: Boolean): Int =
    if (twoPane) 0 else 2 + (if (hasBudgetBar) 1 else 0) + (if (hasBillsCard) 1 else 0)
