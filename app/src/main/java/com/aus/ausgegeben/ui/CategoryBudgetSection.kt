package com.aus.ausgegeben.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusDirection
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.aus.ausgegeben.R
import com.aus.ausgegeben.data.AppRepository
import com.aus.ausgegeben.data.entity.*
import com.aus.ausgegeben.ui.components.*
import com.aus.ausgegeben.ui.theme.*
import com.aus.ausgegeben.util.CurrencyUtils
import com.aus.ausgegeben.util.iconForCategory
import java.text.NumberFormat
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun CategoryBudgetManager(repository: AppRepository, uid: String, currency: String, globalBudget: Double?) {
    val categories by repository.allCategories.collectAsStateWithLifecycle(initialValue = emptyList())
    val snapshot by repository.categoryBudgets.collectAsStateWithLifecycle(initialValue = AppRepository.BudgetSnapshot())
    val eligible = categories.filter { it.transactionType == "expense" && it.migrationState == null }
    val eligibleIds = eligible.map { it.id }.toSet()
    val budgets = snapshot.budgets.filter { it.categoryId in eligibleIds }
    val budgetsById = budgets.associateBy { it.categoryId }
    val allocation = budgetAllocation(budgets, globalBudget)
    var selectedId by rememberSaveable { mutableStateOf<String?>(null) }
    val selected = eligible.firstOrNull { it.id == selectedId }
    var amount by rememberSaveable { mutableStateOf("") }
    var threshold by rememberSaveable { mutableStateOf("80") }
    var revision by rememberSaveable { mutableStateOf<Long?>(null) }
    var failed by remember { mutableStateOf(false) }
    var saving by remember { mutableStateOf(false) }
    LaunchedEffect(eligibleIds) {
        if (categories.isNotEmpty() && selectedId !in eligibleIds) selectedId = null
    }
    val scope = rememberCoroutineScope()
    fun save(remove: Boolean) {
        if (saving) return
        val cat = selected ?: return
        saving = true; failed = false
        scope.launch {
            val parsed = CurrencyUtils.parseAmount(amount)
            val budget = if (remove) null else CategoryBudget(cat.id, parsed ?: 0.0, threshold.toIntOrNull() ?: 0)
            val result = repository.saveCategoryBudget(uid, cat.id, budget, revision)
            saving = false; failed = result.isFailure
            if (result.isSuccess) selectedId = null
        }
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = AppSpacing.md, vertical = AppSpacing.xs)
            .appGlassCard(shape = RoundedCornerShape(AppRadius.card))
            .padding(AppSpacing.md),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically
        ) {
            Column {
                Text(
                    text = stringResource(R.string.category_budget_title),
                    style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.Bold),
                    color = MaterialTheme.colorScheme.onSurface
                )
                Text(
                    text = stringResource(R.string.category_budget_repeat),
                    style = MaterialTheme.typography.bodySmall,
                    color = readableSecondaryColor()
                )
            }
        }

        // Allocation statistics box
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(AppRadius.interactive))
                .background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.5f))
                .padding(12.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically
        ) {
            Column {
                Text(
                    text = stringResource(R.string.category_budget_allocated),
                    style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                    color = readableSecondaryColor()
                )
                Text(
                    text = CurrencyUtils.formatAmount(allocation.total, currency),
                    style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.Bold),
                    color = MaterialTheme.colorScheme.onSurface
                )
            }
            allocation.unallocated?.let { unallocated ->
                Column(horizontalAlignment = Alignment.End) {
                    Text(
                        text = stringResource(R.string.category_budget_unallocated),
                        style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                        color = readableSecondaryColor()
                    )
                    Text(
                        text = CurrencyUtils.formatAmount(unallocated, currency),
                        style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.Bold),
                        color = financeIncomeTextColor()
                    )
                }
            }
        }

        if (allocation.overAllocated > 0) {
            Text(
                text = stringResource(R.string.category_budget_above) + ": " + CurrencyUtils.formatAmount(allocation.overAllocated, currency),
                style = MaterialTheme.typography.bodySmall,
                color = financeExpenseTextColor()
            )
        }
        if (snapshot.incomplete || snapshot.error) {
            Text(
                text = stringResource(R.string.category_budget_incomplete),
                style = MaterialTheme.typography.bodySmall,
                color = financeExpenseTextColor()
            )
        }

        HorizontalDivider(color = appDividerColor(), thickness = 0.5.dp)

        if (budgets.isEmpty()) {
            Text(
                text = stringResource(R.string.category_budget_empty),
                style = MaterialTheme.typography.bodyMedium,
                color = readableSecondaryColor(),
                modifier = Modifier.padding(vertical = 4.dp)
            )
        }

        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            eligible.forEach { cat ->
                val budget = budgetsById[cat.id]
                val catColor = Color(cat.colorInt)
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(AppRadius.interactive))
                        .smoothClickable {
                            selectedId = cat.id
                            // Not toString(): from ten million up it yields "1.0E7", which the
                            // strict parse below rejects, so an existing budget opened invalid.
                            amount = budget?.monthlyLimit?.let { CurrencyUtils.formatAmountForInput(it) } ?: ""
                            threshold = (budget?.warningThresholdPercent ?: 80).toString()
                            revision = budget?.updatedAt
                            failed = false
                        }
                        .padding(horizontal = 8.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                        modifier = Modifier.weight(1f)
                    ) {
                        Box(
                            modifier = Modifier
                                .size(36.dp)
                                .clip(CircleShape)
                                .background(catColor.copy(alpha = 0.15f)),
                            contentAlignment = Alignment.Center
                        ) {
                            Icon(
                                imageVector = iconForCategory(cat.iconName, cat.name),
                                contentDescription = null,
                                tint = catColor,
                                modifier = Modifier.size(18.dp)
                            )
                        }
                        Text(
                            text = cat.name,
                            style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                            color = MaterialTheme.colorScheme.onSurface
                        )
                    }
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        if (budget != null) {
                            Text(
                                text = CurrencyUtils.formatAmount(budget.monthlyLimit, currency),
                                style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Bold),
                                color = MaterialTheme.colorScheme.onSurface
                            )
                            Text(
                                text = "${budget.warningThresholdPercent}%",
                                style = MaterialTheme.typography.labelSmall,
                                color = readableSecondaryColor()
                            )
                        } else {
                            Text(
                                text = stringResource(R.string.settings_monthly_limit_not_set),
                                style = MaterialTheme.typography.bodySmall,
                                color = readableSecondaryColor()
                            )
                        }
                        Icon(
                            imageVector = Icons.Rounded.ChevronRight,
                            contentDescription = null,
                            tint = navigationInactiveColor(),
                            modifier = Modifier.size(18.dp)
                        )
                    }
                }
            }
        }
    }

    selected?.let { cat ->
        var confirmRemoval by remember(cat.id) { mutableStateOf(false) }
        var amountTouched by remember(cat.id) { mutableStateOf(false) }
        var thresholdTouched by remember(cat.id) { mutableStateOf(false) }
        val parsed = CurrencyUtils.parseAmount(amount)
        val amountValid = parsed != null && parsed > 0 && parsed < 1e9
        val percent = threshold.toIntOrNull()
        val thresholdValid = percent != null && percent in 1..100 && Regex("[0-9]+").matches(threshold)
        val valid = amountValid && thresholdValid
        val catSheetState = rememberFullSheetState()
        val catFocusManager = LocalFocusManager.current
        ModalBottomSheet(
            onDismissRequest = { if (!saving) selectedId = null },
            sheetState = catSheetState,
            containerColor = appSheetContainerColor(),
            scrimColor = appSheetScrimColor(),
            contentWindowInsets = { appSheetWindowInsets() },
            dragHandle = { AppSheetDragHandle() },
            shape = AppSheetShape,
        ) {
            Column(
                Modifier
                    .fillMaxWidth()
                    .sheetImeAndNavBarPadding()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = AppSpacing.base)
                    .padding(bottom = AppSpacing.lg),
                verticalArrangement = Arrangement.spacedBy(AppSpacing.md)
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp)
                ) {
                    Box(
                        modifier = Modifier
                            .size(44.dp)
                            .clip(CircleShape)
                            .background(Color(cat.colorInt).copy(alpha = 0.15f)),
                        contentAlignment = Alignment.Center
                    ) {
                        Icon(
                            imageVector = iconForCategory(cat.iconName, cat.name),
                            contentDescription = null,
                            tint = Color(cat.colorInt),
                            modifier = Modifier.size(24.dp)
                        )
                    }
                    Column {
                        Text(cat.name, style = MaterialTheme.typography.titleLarge.copy(fontWeight = FontWeight.Bold), color = MaterialTheme.colorScheme.onSurface)
                        Text(stringResource(R.string.category_budget_title), style = MaterialTheme.typography.bodySmall, color = readableSecondaryColor())
                    }
                }
                OutlinedTextField(
                    value = amount,
                    onValueChange = { amount = it; amountTouched = true },
                    label = { Text(stringResource(R.string.category_budget_limit)) },
                    isError = amountTouched && !amountValid,
                    singleLine = true,
                    colors = appTextFieldColors(),
                    shape = RoundedCornerShape(AppRadius.interactive),
                    keyboardOptions = KeyboardOptions(
                        keyboardType = KeyboardType.Decimal,
                        imeAction = ImeAction.Next,
                    ),
                    keyboardActions = KeyboardActions(
                        onNext = { catFocusManager.moveFocus(FocusDirection.Down) },
                    ),
                    modifier = Modifier.fillMaxWidth()
                )
                OutlinedTextField(
                    value = threshold,
                    onValueChange = { threshold = it; thresholdTouched = true },
                    label = { Text(stringResource(R.string.category_budget_threshold)) },
                    isError = thresholdTouched && !thresholdValid,
                    singleLine = true,
                    colors = appTextFieldColors(),
                    shape = RoundedCornerShape(AppRadius.interactive),
                    keyboardOptions = KeyboardOptions(
                        keyboardType = KeyboardType.Number,
                        imeAction = ImeAction.Done,
                    ),
                    keyboardActions = KeyboardActions(
                        onDone = {
                            catFocusManager.clearFocus()
                            if (valid && !saving) save(false)
                        },
                    ),
                    modifier = Modifier.fillMaxWidth()
                )
                if ((amountTouched && !amountValid) || (thresholdTouched && !thresholdValid)) {
                    Text(stringResource(R.string.category_budget_invalid), color = financeExpenseTextColor(), style = MaterialTheme.typography.bodySmall)
                }
                if (failed) Text(stringResource(R.string.category_budget_conflict), color = financeExpenseTextColor(), style = MaterialTheme.typography.bodySmall)
                AppButton(
                    onClick = { save(false) },
                    enabled = valid && !saving,
                    containerColor = MaterialTheme.colorScheme.primary,
                    contentColor = contrastColorOn(MaterialTheme.colorScheme.primary),
                    modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)
                ) {
                    Text(stringResource(R.string.action_save))
                }
                if (cat.id in budgetsById) {
                    TextButton(
                        onClick = { confirmRemoval = true },
                        enabled = !saving,
                        modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)
                    ) {
                        Text(stringResource(R.string.category_budget_remove), color = financeExpenseTextColor())
                    }
                }
            }
        }
        if (confirmRemoval) {
            AppDestructiveConfirmDialog(
                onDismissRequest = { confirmRemoval = false },
                title = { Text(stringResource(R.string.category_budget_remove)) },
                text = { AppDialogBodyText(stringResource(R.string.category_budget_remove_confirm, cat.name)) },
                confirmLabel = stringResource(R.string.category_budget_remove),
                dismissLabel = stringResource(R.string.action_cancel),
                onConfirm = {
                    confirmRemoval = false
                    save(true)
                },
            )
        }
    }
}

/**
 * Which semantic colour the overage/remaining amount line of a category budget card takes.
 *
 * `over` is the only state where the amount is money already spent beyond the limit, so it is
 * the only state that may use the expense (red) ink. `projected` means actual spending is still
 * within budget and only the anticipated total exceeds it, so it follows the amber warning ink
 * used by the status label directly above it. Every other state shows the remaining budget and
 * stays neutral.
 */
internal enum class CategoryBudgetAmountTone { Expense, Warning, Secondary }

/** Split out of the composable so the state → tone mapping is unit-testable without Compose. */
internal fun categoryBudgetAmountTone(state: String): CategoryBudgetAmountTone = when (state) {
    "over" -> CategoryBudgetAmountTone.Expense
    "projected" -> CategoryBudgetAmountTone.Warning
    else -> CategoryBudgetAmountTone.Secondary
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun CategoryBudgetProgressSection(
    progress: List<CategoryBudgetProgress>,
    incomplete: Boolean,
    currency: String,
    privacyMode: Boolean = false,
    onManage: () -> Unit = {}
) {
    fun fmt(v: Double) = if (privacyMode) "•••••" else CurrencyUtils.formatAmount(v, currency)
    if (progress.isEmpty()) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 6.dp)
                .appGlassCard(shape = RoundedCornerShape(AppRadius.card))
                .padding(16.dp)
        ) {
            // The button sits under the text: beside it, at large text on a narrow phone, it
            // left the title and hint a column a few letters wide.
            Column(horizontalAlignment = Alignment.End) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Box(
                        modifier = Modifier
                            .size(40.dp)
                            .appGlassCard(CircleShape),
                        contentAlignment = Alignment.Center
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.PieChart,
                            contentDescription = null,
                            tint = MaterialTheme.colorScheme.primary,
                            modifier = Modifier.size(20.dp)
                        )
                    }
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = stringResource(R.string.category_budget_title),
                            style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                            color = MaterialTheme.colorScheme.onSurface
                        )
                        Text(
                            text = stringResource(R.string.category_budget_empty),
                            style = MaterialTheme.typography.bodySmall,
                            color = readableSecondaryColor()
                        )
                    }
                }
                TextButton(onClick = onManage) {
                    Text(
                        text = stringResource(R.string.category_budget_setup),
                        style = MaterialTheme.typography.labelLarge.copy(color = MaterialTheme.colorScheme.primary)
                    )
                }
            }
        }
        return
    }

    Box(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 6.dp)
            .appGlassCard(shape = RoundedCornerShape(AppRadius.card))
            .padding(16.dp)
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Column {
                    Text(
                        text = stringResource(R.string.category_budget_title),
                        style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.Bold),
                        color = MaterialTheme.colorScheme.onSurface
                    )
                    Text(
                        text = stringResource(R.string.category_budget_current),
                        style = MaterialTheme.typography.labelSmall,
                        color = readableSecondaryColor()
                    )
                }
                TextButton(onClick = onManage) {
                    Text(
                        text = stringResource(R.string.action_edit),
                        style = MaterialTheme.typography.labelLarge.copy(color = MaterialTheme.colorScheme.primary)
                    )
                }
            }

            if (incomplete) {
                Text(
                    text = stringResource(R.string.category_budget_incomplete),
                    style = MaterialTheme.typography.bodySmall,
                    color = financeExpenseTextColor()
                )
            }

            progress.forEach { p ->
                val catColor = Color(p.category.colorInt)
                val statusBarColor = if (incomplete) MaterialTheme.colorScheme.onSurfaceVariant else when (p.state) {
                    "over" -> financeExpenseColor()
                    "projected", "warning", "reached" -> financeWarningColor()
                    else -> financeIncomeColor()
                }
                val statusColor = if (incomplete) readableSecondaryColor() else when (p.state) {
                    "over" -> financeExpenseTextColor()
                    "projected", "warning", "reached" -> financeWarningTextColor()
                    else -> financeIncomeTextColor()
                }

                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(AppRadius.interactive))
                        .background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.35f))
                        .padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    NameAmountLayout(
                        modifier = Modifier.fillMaxWidth(),
                        name = {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp)
                            ) {
                                Box(
                                    modifier = Modifier
                                        .size(32.dp)
                                        .clip(CircleShape)
                                        .background(catColor.copy(alpha = 0.15f)),
                                    contentAlignment = Alignment.Center
                                ) {
                                    Icon(
                                        imageVector = iconForCategory(p.category.iconName, p.category.name),
                                        contentDescription = null,
                                        tint = catColor,
                                        modifier = Modifier.size(16.dp)
                                    )
                                }
                                Text(
                                    text = p.category.name,
                                    style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
                                    color = MaterialTheme.colorScheme.onSurface
                                )
                            }
                        },
                        amount = {
                            Column(
                                horizontalAlignment = Alignment.End,
                                verticalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                Text(
                                    text = stringResource(
                                        if (p.upcoming > 0) R.string.category_budget_anticipated
                                        else R.string.category_budget_spent
                                    ),
                                    style = MaterialTheme.typography.labelSmall,
                                    color = readableSecondaryColor(),
                                )
                                Text(
                                    text = fmt(p.spent) + " / " + fmt(p.budget.monthlyLimit),
                                    style = MaterialTheme.typography.bodyMedium.copy(
                                        fontWeight = FontWeight.Bold,
                                        fontFeatureSettings = "tnum",
                                    ),
                                    color = MaterialTheme.colorScheme.onSurface,
                                )
                            }
                        },
                    )

                    LinearProgressIndicator(
                        progress = { (p.percent / 100).toFloat().coerceIn(0f, 1f) },
                        color = statusBarColor,
                        trackColor = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.3f),
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(6.dp)
                            .clip(CircleShape)
                            .semantics { contentDescription = p.category.name }
                    )

                    if (p.upcoming > 0) {
                        // Additive clarification (F-05): the progress above keeps its
                        // anticipated meaning, while this line separates money already
                        // spent from future-dated, committed rows.
                        Text(
                            text = stringResource(R.string.category_budget_spent_to_date) + ": " +
                                fmt(p.spentToDate) + " · " +
                                stringResource(R.string.category_budget_upcoming) + ": " +
                                fmt(p.upcoming),
                            style = MaterialTheme.typography.labelSmall.copy(fontFeatureSettings = "tnum"),
                            color = readableSecondaryColor()
                        )
                    }

                    FlowRow(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        val percent = NumberFormat.getPercentInstance(CurrencyUtils.localeForDisplay())
                            .format(p.percent / 100)
                        val status = when (p.state) {
                            "over" -> R.string.category_budget_over
                            "projected" -> R.string.category_budget_projected
                            "reached" -> R.string.category_budget_reached
                            "warning" -> R.string.category_budget_warning
                            else -> R.string.category_budget_normal
                        }
                        Text(
                            text = if (incomplete) stringResource(R.string.budget_used, percent)
                            else "${stringResource(status)} · $percent",
                            style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Medium),
                            color = statusColor
                        )

                        if (!incomplete) {
                            Text(
                                text = stringResource(
                                    when {
                                        p.state == "projected" -> R.string.category_budget_projected_over
                                        p.overspent > 0 -> R.string.category_budget_overspent
                                        else -> R.string.category_budget_remaining
                                    }
                                ) + ": " + fmt(if (p.overspent > 0) p.overspent else p.remaining),
                                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                color = when (categoryBudgetAmountTone(p.state)) {
                                    CategoryBudgetAmountTone.Expense -> financeExpenseTextColor()
                                    CategoryBudgetAmountTone.Warning -> financeWarningTextColor()
                                    CategoryBudgetAmountTone.Secondary -> readableSecondaryColor()
                                }
                            )
                        }
                    }
                }
            }
        }
    }
}
