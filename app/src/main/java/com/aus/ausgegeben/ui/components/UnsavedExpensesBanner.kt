package com.aus.ausgegeben.ui.components

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.aus.ausgegeben.R
import com.aus.ausgegeben.data.PendingExpenseOperation
import com.aus.ausgegeben.ui.theme.AppRadius
import com.aus.ausgegeben.ui.theme.AppSpacing
import com.aus.ausgegeben.ui.theme.financeExpenseTextColor
import com.aus.ausgegeben.util.CurrencyUtils
import java.text.DateFormat
import java.util.Date

/**
 * Transactions, edits and deletions that were reported as saved offline and then refused by
 * the server (SYNC-001). This device holds the only copy, so an entry leaves the list only when it is
 * saved or explicitly discarded.
 */
@Composable
fun UnsavedExpensesBanner(
    operations: List<PendingExpenseOperation>,
    currencyCode: String,
    privacyMode: Boolean,
    onRetry: (PendingExpenseOperation) -> Unit,
    onDiscard: (PendingExpenseOperation) -> Unit,
    modifier: Modifier = Modifier,
) {
    if (operations.isEmpty()) return
    var discarding by remember { mutableStateOf<PendingExpenseOperation?>(null) }
    val color = financeExpenseTextColor()
    Box(
        modifier = modifier
            .fillMaxWidth()
            .appGlassCard(shape = RoundedCornerShape(AppRadius.card)),
    ) {
        Column(modifier = Modifier.padding(start = AppSpacing.md, end = AppSpacing.md, top = 12.dp)) {
            Text(
                text = pluralStringResource(R.plurals.unsaved_expenses_warning, operations.size, operations.size),
                style = MaterialTheme.typography.bodySmall,
                color = color,
            )
            Column(modifier = Modifier.heightIn(max = 220.dp).verticalScroll(rememberScrollState())) {
                operations.forEach { operation ->
                    val content = operation.content ?: return@forEach
                    val amount = if (privacyMode) "•••••" else CurrencyUtils.formatAmount(content.amount, currencyCode)
                    val date = DateFormat.getDateInstance(DateFormat.MEDIUM, CurrencyUtils.localeForDisplay())
                        .format(Date(content.dateMillis))
                    val kind = operation.change?.let {
                        stringResource(if (it.deleted) R.string.unsaved_expense_deleted else R.string.unsaved_expense_edited)
                    }
                    Text(
                        text = listOf(kind.orEmpty(), amount, date, content.note).filter { it.isNotBlank() }.joinToString(" · "),
                        modifier = Modifier.padding(top = AppSpacing.sm),
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = MaterialTheme.colorScheme.onSurface,
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(AppSpacing.sm)) {
                        TextButton(onClick = { onRetry(operation) }) {
                            Text(stringResource(R.string.unsaved_expense_retry), color = color, fontWeight = FontWeight.Bold)
                        }
                        TextButton(onClick = { discarding = operation }) {
                            Text(stringResource(R.string.add_discard), color = color, fontWeight = FontWeight.Bold)
                        }
                    }
                }
            }
        }
    }
    discarding?.let { operation ->
        AppDestructiveConfirmDialog(
            onDismissRequest = { discarding = null },
            onConfirm = {
                discarding = null
                onDiscard(operation)
            },
            confirmLabel = stringResource(R.string.add_discard),
            title = {
                Text(
                    stringResource(
                        if (operation.change == null) R.string.unsaved_expense_discard_title
                        else R.string.unsaved_change_discard_title,
                    ),
                )
            },
            text = {
                AppDialogBodyText(
                    stringResource(
                        if (operation.change == null) R.string.unsaved_expense_discard_body
                        else R.string.unsaved_change_discard_body,
                    ),
                )
            },
        )
    }
}
