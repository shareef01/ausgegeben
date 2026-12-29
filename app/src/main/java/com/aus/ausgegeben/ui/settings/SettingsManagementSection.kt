package com.aus.ausgegeben.ui.settings

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.aus.ausgegeben.R
import com.aus.ausgegeben.ui.SettingsActionRow
import com.aus.ausgegeben.ui.components.*
import com.aus.ausgegeben.ui.theme.*
import com.aus.ausgegeben.util.formatFullDate

@Composable
fun SettingsManagementSection(
    onNavigateToCategories: () -> Unit,
    onOpenRecurring: () -> Unit = {},
    onExportCsv: () -> Unit,
    onExportBackup: () -> Unit,
    onRestoreBackup: () -> Unit,
    onReplaceBackup: () -> Unit,
    lastBackupAt: Long? = null,
) {
    val context = LocalContext.current
    Column {
        GroupedSectionLabel(text = stringResource(R.string.settings_section_management))
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = AppSpacing.md)
                .appGlassCard(shape = RoundedCornerShape(AppRadius.card)),
        ) {
            Column {
                SettingsActionRow(
                    icon = Icons.Rounded.Category,
                    tint = MaterialTheme.colorScheme.primary,
                    title = stringResource(R.string.settings_categories),
                    subtitle = stringResource(R.string.settings_categories_subtitle),
                    onClick = onNavigateToCategories,
                )
                IosSeparator(insetStart = AppLayoutTokens.settingsDividerInset)
                SettingsActionRow(
                    icon = Icons.Rounded.Repeat,
                    tint = MaterialTheme.colorScheme.primary,
                    title = stringResource(R.string.recurring_title),
                    subtitle = stringResource(R.string.recurring_contract),
                    onClick = onOpenRecurring,
                )
                IosSeparator(insetStart = AppLayoutTokens.settingsDividerInset)
                SettingsActionRow(
                    icon = Icons.Rounded.FileDownload,
                    tint = settingsIconTintMuted(),
                    title = stringResource(R.string.settings_export_csv),
                    subtitle = stringResource(R.string.settings_export_subtitle),
                    onClick = onExportCsv,
                )
                IosSeparator(insetStart = AppLayoutTokens.settingsDividerInset)
                SettingsActionRow(
                    icon = Icons.Rounded.Backup,
                    tint = settingsIconTintMuted(),
                    title = stringResource(R.string.settings_export_backup),
                    subtitle = listOfNotNull(
                        lastBackupAt?.let { stringResource(R.string.backup_last_exported, formatFullDate(context, it)) },
                        stringResource(R.string.settings_export_backup_subtitle),
                    ).joinToString(" "),
                    onClick = onExportBackup,
                )
                IosSeparator(insetStart = AppLayoutTokens.settingsDividerInset)
                SettingsActionRow(
                    icon = Icons.Rounded.Restore,
                    tint = settingsIconTintMuted(),
                    title = stringResource(R.string.settings_restore_backup),
                    subtitle = stringResource(R.string.settings_restore_backup_subtitle),
                    onClick = onRestoreBackup,
                )
                IosSeparator(insetStart = AppLayoutTokens.settingsDividerInset)
                SettingsActionRow(
                    icon = Icons.Rounded.SwapHoriz,
                    tint = settingsDestructiveColor(),
                    title = stringResource(R.string.settings_replace_backup),
                    subtitle = stringResource(R.string.settings_replace_backup_subtitle),
                    onClick = onReplaceBackup,
                )
            }
        }
    }
}
