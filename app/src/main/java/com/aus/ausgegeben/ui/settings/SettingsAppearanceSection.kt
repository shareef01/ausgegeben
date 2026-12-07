package com.aus.ausgegeben.ui.settings

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.aus.ausgegeben.R
import com.aus.ausgegeben.ui.SettingsActionRow
import com.aus.ausgegeben.ui.SettingsSwitchRow
import com.aus.ausgegeben.ui.components.*
import com.aus.ausgegeben.ui.label
import com.aus.ausgegeben.ui.theme.*
import com.aus.ausgegeben.util.CurrencyUtils

@Composable
fun SettingsAppearanceSection(
    themeMode: ThemeMode,
    language: String,
    currency: String,
    highContrast: Boolean = false,
    privacyMode: Boolean = false,
    onHighContrastChange: (Boolean) -> Unit = {},
    onPrivacyModeChange: (Boolean) -> Unit = {},
    onShowThemeSheet: () -> Unit,
    onShowLanguageSheet: () -> Unit,
    onShowCurrencySheet: () -> Unit,
) {
    Column {
        GroupedSectionLabel(text = stringResource(R.string.settings_section_appearance))
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = AppSpacing.md)
                .appGlassCard(shape = RoundedCornerShape(AppRadius.card)),
        ) {
            Column {
                SettingsActionRow(
                    icon = Icons.Rounded.Palette,
                    tint = settingsIconTintAccent(),
                    title = stringResource(R.string.settings_theme),
                    subtitle = themeMode.label(),
                    onClick = onShowThemeSheet,
                )
                IosSeparator(insetStart = AppLayoutTokens.settingsDividerInset)
                SettingsSwitchRow(
                    icon = Icons.Rounded.Contrast,
                    tint = settingsIconTintAccent(),
                    title = stringResource(R.string.settings_high_contrast),
                    subtitle = stringResource(R.string.settings_high_contrast_subtitle),
                    checked = highContrast,
                    onCheckedChange = onHighContrastChange,
                )
                IosSeparator(insetStart = AppLayoutTokens.settingsDividerInset)
                SettingsSwitchRow(
                    icon = Icons.Rounded.VisibilityOff,
                    tint = settingsIconTintAccent(),
                    title = stringResource(R.string.privacy_mode_title),
                    subtitle = stringResource(R.string.privacy_mode_subtitle),
                    checked = privacyMode,
                    onCheckedChange = onPrivacyModeChange,
                )
                IosSeparator(insetStart = AppLayoutTokens.settingsDividerInset)
                SettingsActionRow(
                    icon = Icons.Rounded.Language,
                    tint = settingsIconTintAccent(),
                    title = stringResource(R.string.settings_language),
                    subtitle = if (language == "de") stringResource(R.string.lang_german) else stringResource(R.string.lang_english),
                    onClick = onShowLanguageSheet,
                )
                IosSeparator(insetStart = AppLayoutTokens.settingsDividerInset)
                SettingsActionRow(
                    icon = Icons.Rounded.Payments,
                    tint = settingsIconTintAccent(),
                    title = stringResource(R.string.settings_currency),
                    subtitle = CurrencyUtils.labelFor(currency),
                    onClick = onShowCurrencySheet,
                )
            }
        }
    }
}
