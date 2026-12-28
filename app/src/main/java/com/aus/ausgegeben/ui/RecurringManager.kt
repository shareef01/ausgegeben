package com.aus.ausgegeben.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.mapSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.ui.focus.FocusDirection
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.aus.ausgegeben.R
import com.aus.ausgegeben.data.entity.Category
import com.aus.ausgegeben.data.entity.Recurrence
import com.aus.ausgegeben.data.entity.RecurringTemplate
import com.aus.ausgegeben.ui.components.*
import com.aus.ausgegeben.ui.theme.*
import com.aus.ausgegeben.util.CurrencyUtils
import com.aus.ausgegeben.util.iconForCategory
import java.time.ZoneId
import java.util.UUID

@Composable
fun RecurringManager(
    vm: RecurringViewModel,
    categories: List<Category>,
    owner: String?,
    canWrite: Boolean,
    currencyCode: String = "EUR",
) {
    var open by remember(owner) { mutableStateOf(false) }
    RecurringManagerSheet(
        isOpen = open,
        onDismissRequest = { open = false },
        vm = vm,
        categories = categories,
        owner = owner,
        canWrite = canWrite,
        currencyCode = currencyCode,
    )
}

private val recurringDraftSaver = mapSaver<RecurringTemplate?>(
    save = { template -> template?.let { it.payload() + ("id" to it.id) }.orEmpty() },
    restore = { fields -> (fields["id"] as? String)?.let { RecurringTemplate.from(it, fields) } },
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun RecurringManagerSheet(
    isOpen: Boolean,
    onDismissRequest: () -> Unit,
    vm: RecurringViewModel,
    categories: List<Category>,
    owner: String?,
    canWrite: Boolean,
    currencyCode: String,
) = key(owner) {
    var draft by rememberSaveable(stateSaver = recurringDraftSaver) { mutableStateOf<RecurringTemplate?>(null) }
    var expected by rememberSaveable { mutableStateOf<Long?>(null) }
    var removing by remember(owner) { mutableStateOf<RecurringTemplate?>(null) }
    var skipping by remember(owner) { mutableStateOf<Pair<RecurringTemplate, String>?>(null) }
    val snapshot by vm.snapshot.collectAsStateWithLifecycle()
    val busy by vm.busy.collectAsStateWithLifecycle()
    val error by vm.error.collectAsStateWithLifecycle()
    val issueState by vm.issueState.collectAsStateWithLifecycle()
    val issues by vm.issues.collectAsStateWithLifecycle()
    var localError by remember { mutableStateOf(false) }
    val rows = if (snapshot.owner == owner) snapshot.rows else emptyList()

    if (isOpen && owner != null) {
        val sheetState = rememberFullSheetState()
        ModalBottomSheet(
            onDismissRequest = { if (!busy) onDismissRequest() },
            sheetState = sheetState,
            containerColor = appSheetContainerColor(),
            scrimColor = appSheetScrimColor(),
            contentWindowInsets = { appSheetWindowInsets() },
            dragHandle = { AppSheetDragHandle() },
            shape = AppSheetShape,
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .sheetImeAndNavBarPadding()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = AppSpacing.base)
                    .padding(bottom = AppSpacing.lg),
                verticalArrangement = Arrangement.spacedBy(AppSpacing.md),
            ) {
                com.aus.ausgegeben.ui.components.RecurringIssuesBanner(issueState)
                // Header
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = stringResource(R.string.recurring_title),
                        style = MaterialTheme.typography.titleLarge.copy(fontWeight = FontWeight.Bold),
                        color = MaterialTheme.colorScheme.onSurface,
                    )

                    Row(
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        if (canWrite) {
                            AppIconButton(
                                onClick = vm::synchronize,
                                icon = Icons.Rounded.Sync,
                                contentDescription = stringResource(R.string.recurring_refresh),
                                enabled = !busy,
                                tint = MaterialTheme.colorScheme.primary,
                            )
                        }
                        IconButton(onClick = onDismissRequest) {
                            Icon(
                                imageVector = Icons.Rounded.Close,
                                contentDescription = stringResource(R.string.action_close),
                                tint = MaterialTheme.colorScheme.onSurface,
                            )
                        }
                    }
                }

                Text(
                    text = stringResource(R.string.recurring_contract),
                    style = MaterialTheme.typography.bodySmall,
                    color = readableSecondaryColor(),
                    modifier = Modifier.fillMaxWidth(),
                )

                if (canWrite) {
                    AppButton(
                        onClick = {
                            val now = System.currentTimeMillis()
                            val zone = ZoneId.systemDefault().id
                            val start = Recurrence.localDate(now, zone)
                            expected = null
                            draft = RecurringTemplate(
                                id = UUID.randomUUID().toString(),
                                amount = 1.0,
                                categoryId = categories.firstOrNull {
                                    it.transactionType == "expense" && it.id != "0" &&
                                        it.migrationState == null
                                }?.id ?: "",
                                note = "",
                                transactionType = "expense",
                                frequency = "monthly",
                                interval = 1,
                                startDate = start,
                                endDate = null,
                                timeZone = zone,
                                enabled = true,
                                nextIndex = 0,
                                nextDate = start,
                                createdAt = now,
                                updatedAt = now,
                            )
                        },
                        enabled = !busy,
                        modifier = Modifier.fillMaxWidth(),
                        containerColor = MaterialTheme.colorScheme.primary,
                        contentColor = contrastColorOn(MaterialTheme.colorScheme.primary),
                    ) {
                        Icon(Icons.Rounded.Add, contentDescription = null, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(6.dp))
                        Text(stringResource(R.string.recurring_new))
                    }
                }

                if (snapshot.incomplete) {
                    Text(
                        text = stringResource(R.string.recurring_offline),
                        style = MaterialTheme.typography.bodySmall,
                        color = settingsDestructiveColor(),
                    )
                }

                if (error || localError) {
                    Text(
                        text = stringResource(R.string.recurring_error),
                        style = MaterialTheme.typography.bodySmall,
                        color = financeExpenseTextColor(),
                    )
                }

                // A damaged template may not parse into a row at all; say so rather than hide it.
                if (issues.any { issue -> issue.code == "INVALID_RECURRING_TEMPLATE" && rows.none { it.id == issue.templateId } }) {
                    Text(
                        text = stringResource(R.string.recurring_issue_damaged),
                        style = MaterialTheme.typography.bodySmall,
                        color = financeExpenseTextColor(),
                    )
                }

                // Recurring Items List
                if (rows.isEmpty()) {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = 24.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        EmptyStateMessage(
                            icon = Icons.Rounded.Repeat,
                            title = stringResource(R.string.recurring_empty),
                            subtitle = if (canWrite) "" else stringResource(R.string.recurring_offline),
                        )
                    }
                } else {
                    rows.forEach { row ->
                        val cat = categories.firstOrNull { it.id == row.categoryId }
                        val catName = cat?.name ?: stringResource(R.string.record_unknown_category)
                        val frequencyText = if (row.interval <= 1) {
                            stringResource(
                                when (row.frequency) {
                                    "daily" -> R.string.recurring_every_daily_one
                                    "weekly" -> R.string.recurring_every_weekly_one
                                    "monthly" -> R.string.recurring_every_monthly_one
                                    else -> R.string.recurring_every_yearly_one
                                }
                            )
                        } else {
                            val frequencyRes = when (row.frequency) {
                                "daily" -> R.string.recurring_daily
                                "weekly" -> R.string.recurring_weekly
                                "monthly" -> R.string.recurring_monthly
                                else -> R.string.recurring_yearly
                            }
                            "${stringResource(R.string.recurring_every)} ${row.interval} ${stringResource(frequencyRes)}"
                        }
                        val statusText = when {
                            !row.enabled -> stringResource(R.string.recurring_paused)
                            row.nextDate == null -> stringResource(R.string.recurring_ended)
                            else -> stringResource(R.string.recurring_active)
                        }
                        val isScheduled = row.enabled && row.nextDate != null
                        // The pill keeps the brand fill; its label and the icon are ink.
                        val statusColor = if (isScheduled) financeIncomeTextColor() else readableSecondaryColor()
                        val statusFill = if (isScheduled) financeIncomeColor() else readableSecondaryColor()

                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .appGlassCard(RoundedCornerShape(AppRadius.card))
                                .padding(16.dp),
                        ) {
                            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .size(40.dp)
                                            .appGlassCard(CircleShape),
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        Icon(
                                            imageVector = iconForCategory(cat?.iconName ?: "", catName),
                                            contentDescription = null,
                                            tint = MaterialTheme.colorScheme.primary,
                                            modifier = Modifier.size(20.dp),
                                        )
                                    }

                                    Column(modifier = Modifier.weight(1f)) {
                                        Text(
                                            text = row.note.ifBlank { catName },
                                            style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                                            color = MaterialTheme.colorScheme.onSurface,
                                            maxLines = 1,
                                        )
                                        Text(
                                            text = "$catName · $frequencyText",
                                            style = MaterialTheme.typography.bodySmall,
                                            color = readableSecondaryColor(),
                                        )
                                    }

                                    Text(
                                        text = CurrencyUtils.formatAmount(row.amount, currencyCode),
                                        style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.Bold),
                                        color = if (row.transactionType == "income") financeIncomeTextColor() else financeExpenseTextColor(),
                                    )
                                }

                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    ) {
                                        Box(
                                            modifier = Modifier
                                                .clip(RoundedCornerShape(AppRadius.pill))
                                                .background(statusFill.copy(alpha = 0.15f))
                                                .padding(horizontal = 8.dp, vertical = 4.dp),
                                        ) {
                                            Text(
                                                text = statusText,
                                                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Bold),
                                                color = statusColor,
                                            )
                                        }

                                        Text(
                                            text = "${stringResource(R.string.recurring_next)}: ${row.nextDate ?: "—"}",
                                            style = MaterialTheme.typography.labelSmall,
                                            color = readableSecondaryColor(),
                                        )
                                    }

                                    Row(
                                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        AppIconButton(
                                            onClick = {
                                                expected = row.updatedAt
                                                draft = row
                                            },
                                            icon = Icons.Rounded.Edit,
                                            contentDescription = stringResource(R.string.recurring_edit),
                                            enabled = canWrite && !busy,
                                            tint = MaterialTheme.colorScheme.primary,
                                        )
                                        AppIconButton(
                                            onClick = { vm.save(row.copy(enabled = !row.enabled), row.updatedAt) },
                                            icon = if (row.enabled) Icons.Rounded.Pause else Icons.Rounded.PlayArrow,
                                            contentDescription = stringResource(if (row.enabled) R.string.recurring_pause else R.string.recurring_resume),
                                            enabled = canWrite && !busy,
                                            tint = statusColor,
                                        )
                                        AppIconButton(
                                            onClick = { removing = row },
                                            icon = Icons.Rounded.DeleteOutline,
                                            contentDescription = stringResource(R.string.action_delete),
                                            enabled = canWrite && !busy,
                                            tint = settingsDestructiveColor(),
                                        )
                                    }
                                }

                                // An issue whose date the item already moved past (fixed elsewhere)
                                // is stale; the next pass drops it.
                                issues.firstOrNull { it.templateId == row.id && (it.code == "INVALID_RECURRING_TEMPLATE" || it.scheduledDate == row.nextDate) }?.let { issue ->
                                    RecurringRowIssue(
                                        code = issue.code,
                                        date = issue.scheduledDate,
                                        canSkip = canWrite && !busy,
                                        onSkip = { skipping = row to issue.scheduledDate },
                                    )
                                }
                            }
                        }
                    }
                }

                Spacer(Modifier.height(24.dp))
            }
        }
    }

    // Editor Dialog
    draft?.let { d ->
        // Double.toString() prefilled "1500.0" (and "1.0E7" from ten million up),
        // the wrong separator for EUR and not something the user would type.
        var amount by rememberSaveable(d.id) { mutableStateOf(CurrencyUtils.formatAmountForInput(d.amount)) }
        var interval by rememberSaveable(d.id) { mutableStateOf(d.interval.toString()) }
        var note by rememberSaveable(d.id) { mutableStateOf(d.note) }
        var startDate by rememberSaveable(d.id) { mutableStateOf(d.startDate) }
        var endDate by rememberSaveable(d.id) { mutableStateOf(d.endDate ?: "") }

        val parsedAmount = CurrencyUtils.parseAmount(amount)
        val validAmount = parsedAmount != null && parsedAmount > 0 && parsedAmount < 1e9
        val editorFocusManager = LocalFocusManager.current
        AppAlertDialog(
            onDismissRequest = { if (!busy) draft = null },
            title = {
                Text(
                    text = if (expected != null) stringResource(R.string.recurring_edit) else stringResource(R.string.recurring_new),
                    style = MaterialTheme.typography.titleLarge.copy(fontWeight = FontWeight.Bold),
                )
            },
            text = {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(AppSpacing.sm),
                ) {
                    OutlinedTextField(
                        value = amount,
                        onValueChange = { amount = it },
                        isError = amount.isNotBlank() && !validAmount,
                        label = { Text(stringResource(R.string.recurring_amount)) },
                        modifier = Modifier.fillMaxWidth(),
                        singleLine = true,
                        colors = appTextFieldColors(),
                        shape = RoundedCornerShape(AppRadius.interactive),
                        keyboardOptions = KeyboardOptions(
                            keyboardType = KeyboardType.Decimal,
                            imeAction = ImeAction.Next,
                        ),
                        keyboardActions = KeyboardActions(
                            onNext = { editorFocusManager.moveFocus(FocusDirection.Down) },
                        ),
                    )
                    Choice(
                        label = stringResource(R.string.recurring_type),
                        values = listOf("expense", "income", "transfer"),
                        labels = listOf(stringResource(R.string.add_type_expense), stringResource(R.string.add_type_income), stringResource(R.string.add_type_transfer)),
                        selected = d.transactionType,
                    ) { draft = d.copy(transactionType = it, categoryId = "") }

                    val eligible = categories.filter {
                        it.transactionType == d.transactionType && it.id != "0" &&
                            it.migrationState == null
                    }
                    Choice(
                        label = stringResource(R.string.recurring_category),
                        values = eligible.map { it.id },
                        labels = eligible.map { it.name },
                        selected = d.categoryId,
                    ) { draft = d.copy(categoryId = it) }

                    OutlinedTextField(
                        value = note,
                        onValueChange = { note = it.take(2000); draft = d.copy(note = it.take(2000)) },
                        label = { Text(stringResource(R.string.recurring_note)) },
                        colors = appTextFieldColors(),
                        shape = RoundedCornerShape(AppRadius.interactive),
                        keyboardOptions = KeyboardOptions(
                            capitalization = KeyboardCapitalization.Sentences,
                            imeAction = ImeAction.Next,
                        ),
                        keyboardActions = KeyboardActions(
                            onNext = { editorFocusManager.moveFocus(FocusDirection.Down) },
                        ),
                        modifier = Modifier.fillMaxWidth(),
                    )
                    OutlinedTextField(
                        value = interval,
                        onValueChange = { interval = it; localError = false },
                        label = { Text(stringResource(R.string.recurring_every)) },
                        singleLine = true,
                        colors = appTextFieldColors(),
                        shape = RoundedCornerShape(AppRadius.interactive),
                        keyboardOptions = KeyboardOptions(
                            keyboardType = KeyboardType.Number,
                            imeAction = ImeAction.Next,
                        ),
                        keyboardActions = KeyboardActions(
                            onNext = { editorFocusManager.moveFocus(FocusDirection.Down) },
                        ),
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Choice(
                        label = stringResource(R.string.recurring_frequency),
                        values = listOf("daily", "weekly", "monthly", "yearly"),
                        labels = listOf(stringResource(R.string.recurring_daily), stringResource(R.string.recurring_weekly), stringResource(R.string.recurring_monthly), stringResource(R.string.recurring_yearly)),
                        selected = d.frequency,
                    ) { draft = d.copy(frequency = it) }

                    OutlinedTextField(
                        value = startDate,
                        onValueChange = { startDate = it; localError = false; draft = d.copy(startDate = it) },
                        label = { Text(stringResource(R.string.recurring_starts)) },
                        placeholder = { Text("YYYY-MM-DD") },
                        singleLine = true,
                        colors = appTextFieldColors(),
                        shape = RoundedCornerShape(AppRadius.interactive),
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next),
                        keyboardActions = KeyboardActions(
                            onNext = { editorFocusManager.moveFocus(FocusDirection.Down) },
                        ),
                        modifier = Modifier.fillMaxWidth(),
                    )
                    OutlinedTextField(
                        value = endDate,
                        onValueChange = { endDate = it; localError = false; draft = d.copy(endDate = it.ifBlank { null }) },
                        label = { Text(stringResource(R.string.recurring_ends)) },
                        placeholder = { Text("YYYY-MM-DD") },
                        singleLine = true,
                        colors = appTextFieldColors(),
                        shape = RoundedCornerShape(AppRadius.interactive),
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                        keyboardActions = KeyboardActions(
                            onDone = { editorFocusManager.clearFocus() },
                        ),
                        modifier = Modifier.fillMaxWidth(),
                    )
                    if (localError) {
                        Text(
                            text = stringResource(R.string.recurring_error),
                            style = MaterialTheme.typography.bodySmall,
                            color = financeExpenseTextColor(),
                            modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                        )
                    }
                }
            },
            confirmButton = {
                AppButton(
                    onClick = {
                        val parsed = d.copy(
                            amount = parsedAmount ?: Double.NaN,
                            interval = interval.toIntOrNull() ?: 0,
                        )
                        val next = runCatching { parsed.copy(nextDate = Recurrence.date(parsed, parsed.nextIndex)) }.getOrNull()
                        if (next == null || !next.valid()) {
                            localError = true
                        } else {
                            localError = false
                            vm.save(next, expected) { draft = null }
                        }
                    },
                    enabled = canWrite && !busy && validAmount,
                    containerColor = MaterialTheme.colorScheme.primary,
                    contentColor = contrastColorOn(MaterialTheme.colorScheme.primary),
                ) {
                    Text(stringResource(R.string.action_save))
                }
            },
            dismissButton = {
                AppTextButton(
                    onClick = { draft = null },
                    text = stringResource(R.string.action_cancel),
                    enabled = !busy,
                    contentColor = MaterialTheme.colorScheme.onSurface,
                )
            },
        )
    }

    skipping?.let { (row, date) ->
        AppDestructiveConfirmDialog(
            onDismissRequest = { if (!busy) skipping = null },
            title = { Text(stringResource(R.string.recurring_skip_title, date)) },
            text = { AppDialogBodyText(stringResource(R.string.recurring_skip_message)) },
            confirmLabel = stringResource(R.string.recurring_skip_date),
            dismissLabel = stringResource(R.string.action_cancel),
            onConfirm = {
                vm.skip(row, date)
                skipping = null
            },
        )
    }

    removing?.let { row ->
        AppDestructiveConfirmDialog(
            onDismissRequest = { if (!busy) removing = null },
            title = { Text(stringResource(R.string.recurring_delete)) },
            text = { AppDialogBodyText(stringResource(R.string.recurring_delete_message)) },
            confirmLabel = stringResource(R.string.action_delete),
            dismissLabel = stringResource(R.string.action_cancel),
            onConfirm = {
                vm.remove(row)
                removing = null
            },
        )
    }
}

/** What is wrong with one quarantined item, and the skip for a stuck date. */
@Composable
private fun RecurringRowIssue(code: String, date: String, canSkip: Boolean, onSkip: () -> Unit) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(AppRadius.md))
            .background(financeExpenseColor().copy(alpha = 0.10f))
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text(
            text = when (code) {
                "INVALID_RECURRING_TEMPLATE" -> stringResource(R.string.recurring_issue_damaged)
                "RECURRING_CATEGORY_UNAVAILABLE" -> stringResource(R.string.recurring_issue_category, date)
                else -> stringResource(R.string.recurring_issue_stuck, date)
            },
            style = MaterialTheme.typography.bodySmall.copy(fontWeight = FontWeight.SemiBold),
            color = financeExpenseTextColor(),
        )
        if (code != "INVALID_RECURRING_TEMPLATE" && code != "RECURRING_CATEGORY_UNAVAILABLE") {
            OutlinedButton(onClick = onSkip, enabled = canSkip, modifier = Modifier.heightIn(min = 48.dp)) {
                Text(stringResource(R.string.recurring_skip_date), color = financeExpenseTextColor())
            }
        }
    }
}

@Composable
private fun Choice(
    label: String,
    values: List<String>,
    labels: List<String>,
    selected: String,
    onSelect: (String) -> Unit
) {
    var expanded by remember { mutableStateOf(false) }
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(text = label, style = MaterialTheme.typography.labelMedium, color = readableSecondaryColor())
        Box {
            OutlinedButton(
                onClick = { expanded = true },
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp)
                    .semantics {
                        contentDescription = "$label: ${labels.getOrNull(values.indexOf(selected)) ?: "—"}"
                    },
            ) {
                Text(labels.getOrNull(values.indexOf(selected)) ?: "—")
            }
            DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
                values.forEachIndexed { i, value ->
                    DropdownMenuItem(
                        text = { Text(labels[i]) },
                        onClick = {
                            onSelect(value)
                            expanded = false
                        },
                    )
                }
            }
        }
    }
}
