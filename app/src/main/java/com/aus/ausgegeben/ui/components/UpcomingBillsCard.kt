package com.aus.ausgegeben.ui.components

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Schedule
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.aus.ausgegeben.R
import com.aus.ausgegeben.data.entity.Category
import com.aus.ausgegeben.ui.theme.AppRadius
import com.aus.ausgegeben.ui.theme.AppSpacing
import com.aus.ausgegeben.ui.theme.readableSecondaryColor
import com.aus.ausgegeben.util.CurrencyUtils
import com.aus.ausgegeben.util.UpcomingBills
import java.time.LocalDate
import java.time.format.DateTimeFormatter

/** Rows shown on the card; the subtitle and total still cover every bill in the window. */
private const val MAX_ROWS = 3

/**
 * Recurring bills due in the next 30 days that have not been recorded yet (web parity:
 * the Record screen's "upcoming scheduled bills" card). Scheduled, not spent: nothing here
 * moves the period totals or the budget bar.
 */
@Composable
fun UpcomingBillsCard(
    bills: UpcomingBills,
    categoryById: Map<String, Category>,
    currencyCode: String,
    privacyMode: Boolean,
    modifier: Modifier = Modifier,
) {
    if (bills.count == 0) return
    fun fmt(v: Double) = if (privacyMode) "•••••" else CurrencyUtils.formatAmount(v, currencyCode)
    val locale = LocalConfiguration.current.locales[0]
    val dueFormat = remember(locale) {
        DateTimeFormatter.ofPattern(android.text.format.DateFormat.getBestDateTimePattern(locale, "MMMd"), locale)
    }
    val unknown = stringResource(R.string.record_unknown_category)
    val tabular = MaterialTheme.typography.bodyMedium.copy(fontFeatureSettings = "tnum")

    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = AppSpacing.md, vertical = AppSpacing.xs)
            .appGlassCard(shape = RoundedCornerShape(AppRadius.card))
            .padding(horizontal = AppSpacing.md, vertical = AppSpacing.sm),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Icon(
                imageVector = Icons.Rounded.Schedule,
                contentDescription = null,
                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.size(16.dp),
            )
            Spacer(Modifier.width(AppSpacing.xs))
            Text(
                text = stringResource(R.string.record_upcoming_bills),
                style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                color = MaterialTheme.colorScheme.onSurface,
                modifier = Modifier.weight(1f).semantics { heading() },
            )
            Text(
                text = fmt(bills.total),
                style = tabular.copy(fontWeight = FontWeight.SemiBold),
                color = MaterialTheme.colorScheme.onSurface,
            )
        }
        Text(
            text = pluralStringResource(R.plurals.record_upcoming_subtitle, bills.count, bills.count),
            style = MaterialTheme.typography.bodySmall,
            color = readableSecondaryColor(),
        )
        Column(
            modifier = Modifier.padding(top = AppSpacing.xs),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            bills.items.take(MAX_ROWS).forEach { bill ->
                val name = bill.note.trim().ifEmpty { categoryById[bill.categoryId]?.name?.takeIf { it.isNotBlank() } ?: unknown }
                val due = runCatching { LocalDate.parse(bill.date).format(dueFormat) }.getOrDefault(bill.date)
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        text = name,
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurface,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    Text(
                        text = due,
                        style = tabular,
                        color = readableSecondaryColor(),
                        modifier = Modifier.padding(horizontal = AppSpacing.sm),
                    )
                    Text(text = fmt(bill.amount), style = tabular, color = MaterialTheme.colorScheme.onSurface)
                }
            }
        }
    }
}
