package com.aus.ausgegeben.ui.theme

import androidx.compose.material3.ColorScheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver

internal fun colorSchemeFor(
    mode: ThemeMode,
    systemDark: Boolean,
    highContrast: Boolean = false,
): ColorScheme {
    val dark = mode.resolvesDark(systemDark)
    if (highContrast) {
        return if (dark) HighContrastDarkColorScheme else HighContrastLightColorScheme
    }
    return when (mode) {
        ThemeMode.AMOLED -> AmoledColorScheme
        ThemeMode.MIDNIGHT -> MidnightColorScheme
        ThemeMode.OCEAN -> OceanColorScheme
        ThemeMode.FOREST -> ForestColorScheme
        ThemeMode.SUNSET -> SunsetColorScheme
        ThemeMode.LAVENDER -> LavenderColorScheme
        ThemeMode.SOFT_LIGHT -> SoftLightColorScheme
        ThemeMode.SYSTEM, ThemeMode.DARK, ThemeMode.LIGHT -> if (dark) DefaultDarkColorScheme else DefaultLightColorScheme
    }
}

private fun baseDarkScheme(
    primary: Color = AppColors.Accent,
    onPrimary: Color = AppColors.OnAccent,
    tertiary: Color = SystemViolet,
    background: Color = AppColors.Background,
    onBackground: Color = AppColors.OnBackground,
    surface: Color = AppColors.CardSurface,
    surfaceVariant: Color = AppColors.InnerSurface,
    secondary: Color = Color(0xFF1E242D),
    outline: Color = Color(0xFF5E697D),
    outlineVariant: Color = Color(0xFF3A4252),
    onSurfaceVariant: Color = AppColors.OnSurfaceVariant,
    error: Color = AppColors.Expense,
): ColorScheme = darkColorScheme(
    primary = primary,
    onPrimary = onPrimary,
    primaryContainer = surfaceVariant,
    onPrimaryContainer = onBackground,
    secondary = secondary,
    onSecondary = Color.White,
    secondaryContainer = primary.copy(alpha = 0.22f).compositeOver(surface),
    onSecondaryContainer = onBackground,
    tertiary = tertiary,
    onTertiary = readableInkOn(tertiary),
    background = background,
    onBackground = onBackground,
    surface = surface,
    onSurface = onBackground,
    surfaceVariant = surfaceVariant,
    onSurfaceVariant = onSurfaceVariant,
    surfaceContainerLowest = background,
    surfaceContainerLow = surface,
    surfaceContainer = surface,
    surfaceContainerHigh = surfaceVariant,
    surfaceContainerHighest = surfaceVariant,
    outline = outline,
    outlineVariant = outlineVariant,
    error = error,
    onError = readableInkOn(error),
    errorContainer = Color(0xFF2A1212),
    onErrorContainer = Color(0xFFFFDADA)
)

private val DefaultDarkColorScheme = baseDarkScheme()

private val DefaultLightColorScheme = lightColorScheme(
    primary = Color(0xFF0F172A),
    onPrimary = Color.White,
    primaryContainer = Color(0xFFF1F5F9),
    onPrimaryContainer = Color(0xFF0F172A),
    secondary = Color(0xFFF4F5F7),
    onSecondary = Color(0xFF334155),
    secondaryContainer = Color(0xFFE2E8F0),
    onSecondaryContainer = Color(0xFF0F172A),
    tertiary = SystemViolet,
    onTertiary = Color.White,
    background = Color(0xFFFFFFFF),
    onBackground = Color(0xFF0F172A),
    surface = Color.White,
    onSurface = Color(0xFF0F172A),
    surfaceVariant = Color(0xFFF4F5F7),
    onSurfaceVariant = Color(0xFF475569),
    surfaceContainerLowest = Color(0xFFFFFFFF),
    surfaceContainerLow = Color(0xFFF8FAFC),
    surfaceContainer = Color(0xFFFFFFFF),
    surfaceContainerHigh = Color(0xFFF4F5F7),
    surfaceContainerHighest = Color(0xFFE2E8F0),
    outline = Color(0xFF8B93A1),
    outlineVariant = Color(0xFFD5D9E0),
    error = AppColors.ExpenseLight,
    onError = Color.White,
    errorContainer = Color(0xFFFDE8EC),
    onErrorContainer = Color(0xFF6B1024)
)

private val AmoledColorScheme = baseDarkScheme(
    primary = Color.White,
    onPrimary = Color.Black,
    tertiary = Color(0xFFBDBDBD),
    background = Color.Black,
    onBackground = Color.White,
    surface = Color(0xFF070709),
    surfaceVariant = Color(0xFF121216),
    secondary = Color(0xFF16161B),
    outline = Color(0xFF5C5C68),
    outlineVariant = Color(0xFF34343D),
    onSurfaceVariant = Color(0xFFA5A5B0),
)

private val MidnightColorScheme = baseDarkScheme(
    primary = Color(0xFF8AB4FF),
    onPrimary = Color(0xFF070B1A),
    tertiary = Color(0xFFC4B5FD),
    background = Color(0xFF070B1A),
    onBackground = Color(0xFFF8FAFC),
    surface = Color(0xFF0D1326),
    surfaceVariant = Color(0xFF17203A),
    secondary = Color(0xFF111A33),
    outline = Color(0xFF546590),
    outlineVariant = Color(0xFF354366),
    onSurfaceVariant = Color(0xFFAAB4CF),
    error = Color(0xFFFF8A9A),
)

private val OceanColorScheme = baseDarkScheme(
    primary = Color(0xFF56D6C9),
    onPrimary = Color(0xFF061412),
    tertiary = Color(0xFF7EB0E8),
    background = Color(0xFF061412),
    onBackground = Color(0xFFF4FBF9),
    surface = Color(0xFF0B1F1D),
    surfaceVariant = Color(0xFF12332F),
    secondary = Color(0xFF102A27),
    outline = Color(0xFF487E77),
    outlineVariant = Color(0xFF2B5650),
    onSurfaceVariant = Color(0xFFA0C7C1),
    error = Color(0xFFFF8F80),
)

private val ForestColorScheme = baseDarkScheme(
    primary = Color(0xFF22C55E),
    onPrimary = Color(0xFF040F0A),
    tertiary = Color(0xFFFACC15),
    background = Color(0xFF040F0A),
    onBackground = Color(0xFFF2FBF5),
    surface = Color(0xFF0B2416),
    surfaceVariant = Color(0xFF11321F),
    secondary = Color(0xFF0D2D1B),
    outline = Color(0xFF3D7A53),
    outlineVariant = Color(0xFF225233),
    onSurfaceVariant = Color(0xFF9ABFA4),
    error = Color(0xFFF97373),
)

private val SunsetColorScheme = baseDarkScheme(
    primary = Color(0xFFFF9F6E),
    onPrimary = Color(0xFF190B10),
    tertiary = Color(0xFFFFD166),
    background = Color(0xFF190B10),
    onBackground = Color(0xFFFFF7F5),
    surface = Color(0xFF271119),
    surfaceVariant = Color(0xFF3B1A23),
    secondary = Color(0xFF32151E),
    outline = Color(0xFF9A5B67),
    outlineVariant = Color(0xFF6D3440),
    onSurfaceVariant = Color(0xFFE6B2A8),
    error = Color(0xFFFF7A85),
)

private val LavenderColorScheme = lightColorScheme(
    primary = Color(0xFF6D28D9),
    onPrimary = Color.White,
    primaryContainer = Color(0xFFEDE9FE),
    onPrimaryContainer = Color(0xFF2E1065),
    secondary = Color(0xFFF1EEFF),
    onSecondary = Color(0xFF4C1D95),
    secondaryContainer = Color(0xFFEDE9FE),
    onSecondaryContainer = Color(0xFF2E1065),
    tertiary = Color(0xFFDB2777),
    onTertiary = Color.White,
    background = Color(0xFFFCFAFF),
    onBackground = Color(0xFF1E1B2E),
    surface = Color(0xFFFFFFFF),
    onSurface = Color(0xFF1E1B2E),
    surfaceVariant = Color(0xFFF3EEFF),
    onSurfaceVariant = Color(0xFF514766),
    surfaceContainerLowest = Color(0xFFFFFFFF),
    surfaceContainerLow = Color(0xFFFCFAFF),
    surfaceContainer = Color(0xFFFFFFFF),
    surfaceContainerHigh = Color(0xFFF3EEFF),
    surfaceContainerHighest = Color(0xFFEDE9FE),
    outline = Color(0xFF8C7FAE),
    outlineVariant = Color(0xFFD4C5EB),
    error = Color(0xFFC81E45),
    onError = Color.White,
    errorContainer = Color(0xFFFCE7F3),
    onErrorContainer = Color(0xFF831843)
)

private val SoftLightColorScheme = lightColorScheme(
    primary = Color(0xFF73553C),
    onPrimary = Color.White,
    primaryContainer = Color(0xFFF0E3D2),
    onPrimaryContainer = Color(0xFF2A1D14),
    secondary = Color(0xFFEFE7DC),
    onSecondary = Color(0xFF4A3B2E),
    secondaryContainer = Color(0xFFF0E3D2),
    onSecondaryContainer = Color(0xFF2A1D14),
    tertiary = Color(0xFF9D7A63),
    onTertiary = Color.White,
    background = Color(0xFFFAF7F2),
    onBackground = Color(0xFF1D1A17),
    surface = Color(0xFFFFFCF7),
    onSurface = Color(0xFF1D1A17),
    surfaceVariant = Color(0xFFEFE7DA),
    onSurfaceVariant = Color(0xFF55483B),
    surfaceContainerLowest = Color(0xFFFFFCF7),
    surfaceContainerLow = Color(0xFFFAF7F2),
    surfaceContainer = Color(0xFFFFFCF7),
    surfaceContainerHigh = Color(0xFFEFE7DA),
    surfaceContainerHighest = Color(0xFFF0E3D2),
    outline = Color(0xFF8E7E6E),
    outlineVariant = Color(0xFFD1C4B6),
    error = Color(0xFFB91C1C),
    onError = Color.White,
    errorContainer = Color(0xFFF5E8E8),
    onErrorContainer = Color(0xFF5C3A3A)
)

private val HighContrastLightColorScheme = lightColorScheme(
    primary = Color(0xFF000000),
    onPrimary = Color.White,
    primaryContainer = Color(0xFFE5E5EA),
    onPrimaryContainer = Color(0xFF000000),
    secondary = Color(0xFFEFEFF2),
    onSecondary = Color(0xFF000000),
    secondaryContainer = Color(0xFFE5E5EA),
    onSecondaryContainer = Color(0xFF000000),
    tertiary = Color(0xFF0038A8),
    onTertiary = Color.White,
    background = Color(0xFFFFFFFF),
    onBackground = Color(0xFF000000),
    surface = Color(0xFFFFFFFF),
    onSurface = Color(0xFF000000),
    surfaceVariant = Color(0xFFEFEFF2),
    onSurfaceVariant = Color(0xFF1C1C21),
    surfaceContainerLowest = Color(0xFFFFFFFF),
    surfaceContainerLow = Color(0xFFFFFFFF),
    surfaceContainer = Color(0xFFFFFFFF),
    surfaceContainerHigh = Color(0xFFEFEFF2),
    surfaceContainerHighest = Color(0xFFE5E5EA),
    outline = Color(0xFF40404A),
    outlineVariant = Color(0xFF5C5C68),
    error = Color(0xFF9B0022),
    onError = Color.White,
    errorContainer = Color(0xFFFCE7EC),
    onErrorContainer = Color(0xFF6B0017)
)

private val HighContrastDarkColorScheme = baseDarkScheme(
    primary = Color.White,
    onPrimary = Color.Black,
    tertiary = Color(0xFF60A5FA),
    background = Color.Black,
    onBackground = Color.White,
    surface = Color.Black,
    surfaceVariant = Color(0xFF141418),
    secondary = Color(0xFF1E1E24),
    outline = Color(0xFFA8A8B8),
    outlineVariant = Color(0xFF88889A),
    onSurfaceVariant = Color(0xFFE8E8EE),
    error = Color(0xFFFF8FA3),
)
