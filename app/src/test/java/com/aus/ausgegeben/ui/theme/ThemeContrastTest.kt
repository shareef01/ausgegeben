package com.aus.ausgegeben.ui.theme

import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * WCAG 2.1 contrast ratio checks for theme tokens (AA normal text ≥ 4.5:1).
 */
class ThemeContrastTest {

    @Test
    fun darkTheme_secondaryText_onSurface_passesAa() {
        val ratio = contrastRatio(OnSurfaceVariantDark, SurfaceDark)
        assertTrue("onSurfaceVariant on surface: $ratio", ratio >= 4.5)
    }

    @Test
    fun lightTheme_secondaryText_onSurface_passesAa() {
        val ratio = contrastRatio(OnSurfaceVariantLight, SurfaceLight)
        assertTrue("onSurfaceVariant on surface: $ratio", ratio >= 4.5)
    }

    @Test
    fun lightTheme_secondaryText_onSurfaceVariant_passesAa() {
        val ratio = contrastRatio(OnSurfaceVariantLight, SurfaceVariantLight)
        assertTrue("onSurfaceVariant on surfaceVariant: $ratio", ratio >= 4.5)
    }

    @Test
    fun lightTheme_transferText_onWhite_passesAa() {
        val ratio = contrastRatio(TransferGrayLight, SurfaceLight)
        assertTrue("transfer on white: $ratio", ratio >= 4.5)
    }

    @Test
    fun lavender_secondaryText_onSurfaceVariant_passesAa() {
        val ratio = contrastRatio(androidx.compose.ui.graphics.Color(0xFF574F68), androidx.compose.ui.graphics.Color(0xFFF3EEFF))
        assertTrue("lavender onSurfaceVariant: $ratio", ratio >= 4.5)
    }

    @Test
    fun lightTheme_incomeText_onIncomeChip_passesAa() {
        val chipBackground = blendOnWhite(IncomeGreenLight, alpha = 0.1f)
        val ratio = contrastRatio(IncomeGreenLight, chipBackground)
        assertTrue("income on income chip: $ratio", ratio >= 4.5)
    }

    /**
     * Regression guard for the coral-on-white defect: the expense token is tuned as
     * a fill, so used as ink it was ~2.7:1 on light surfaces. Every theme's derived
     * expense text color must clear AA on all three surfaces it can land on.
     */
    @Test
    fun financeExpenseText_passesAaInEveryTheme() {
        for (mode in ThemeMode.entries) {
            val scheme = colorSchemeFor(mode, systemDark = false)
            val surfaces = listOf(scheme.surface, scheme.surfaceVariant, scheme.background)
            val ink = ensureAaTextColor(scheme.error, surfaces)
            for (surface in surfaces) {
                val ratio = contrastRatio(ink, surface)
                assertTrue("$mode expense text on $surface: $ratio", ratio >= AA_TEXT_CONTRAST)
            }
        }
    }

    /**
     * The budget "warning" amber was ~2:1 as label text on every light surface. Its ink
     * variant must clear AA everywhere it can be drawn.
     */
    @Test
    fun financeWarningText_passesAaInEveryTheme() {
        for (mode in ThemeMode.entries) {
            val scheme = colorSchemeFor(mode, systemDark = false)
            val surfaces = listOf(scheme.surface, scheme.surfaceVariant, scheme.background)
            val ink = ensureAaTextColor(WarningAmber, surfaces)
            for (surface in surfaces) {
                val ratio = contrastRatio(ink, surface)
                assertTrue("$mode warning text on $surface: $ratio", ratio >= AA_TEXT_CONTRAST)
            }
        }
    }

    @Test
    fun lightTheme_warningText_isDarkenedButStaysAmber() {
        val scheme = colorSchemeFor(ThemeMode.LIGHT, systemDark = false)
        val ink = ensureAaTextColor(
            WarningAmber,
            listOf(scheme.surface, scheme.surfaceVariant, scheme.background),
        )
        assertTrue("light warning ink should differ from the fill", ink != WarningAmber)
        // Amber, not brown-grey: red and green both clearly above blue.
        assertTrue("expected an amber ink, was $ink", ink.red > ink.blue && ink.green > ink.blue)
    }

    @Test
    fun lightTheme_expenseText_clearsAaAndKeepsTheHue() {
        val lightScheme = colorSchemeFor(ThemeMode.LIGHT, systemDark = false)
        val ink = ensureAaTextColor(
            lightScheme.error,
            listOf(lightScheme.surface, lightScheme.surfaceVariant, lightScheme.background),
        )
        assertTrue("light expense ink must clear AA on surface", contrastRatio(ink, lightScheme.surface) >= AA_TEXT_CONTRAST)
        assertTrue("expected a red-dominant ink, was $ink", ink.red > ink.green && ink.red > ink.blue)
    }

    @Test
    fun darkTheme_expenseText_isUnchangedBrandCoral() {
        val darkScheme = colorSchemeFor(ThemeMode.DARK, systemDark = true)
        val ink = ensureAaTextColor(
            darkScheme.error,
            listOf(darkScheme.surface, darkScheme.surfaceVariant, darkScheme.background),
        )
        assertTrue("dark expense ink should equal the fill: $ink", ink == darkScheme.error)
        assertTrue(contrastRatio(ink, darkScheme.surface) >= AA_TEXT_CONTRAST)
    }

    @Test
    fun financeExpenseFill_clearsNonTextContrastInLightAndDark() {
        val light = colorSchemeFor(ThemeMode.LIGHT, false)
        val dark = colorSchemeFor(ThemeMode.DARK, true)
        assertTrue(light.error == AppColors.ExpenseLight)
        assertTrue(dark.error == AppColors.Expense)
        assertTrue(contrastRatio(light.error, light.surface) >= 3.0)
        assertTrue(contrastRatio(dark.error, dark.surface) >= 3.0)
    }

    @Test
    fun highContrastSchemes_clearAaaTextAndAaOutlines() {
        for (systemDark in listOf(false, true)) {
            val scheme = colorSchemeFor(ThemeMode.SYSTEM, systemDark, highContrast = true)
            assertTrue(contrastRatio(scheme.onSurface, scheme.surface) >= 7.0)
            assertTrue(contrastRatio(scheme.onSurfaceVariant, scheme.surface) >= 7.0)
            assertTrue(contrastRatio(scheme.outline, scheme.surface) >= 4.5)
            assertTrue(contrastRatio(incomeFillFor(scheme), scheme.surface) >= 7.0)
            assertTrue(contrastRatio(scheme.error, scheme.surface) >= 7.0)
        }
    }

    @Test
    fun allSchemes_outlinesAndOnTertiary_clearWcagContrast() {
        for (mode in ThemeMode.entries) {
            for (systemDark in listOf(false, true)) {
                val scheme = colorSchemeFor(mode, systemDark)
                val outlineRatio = contrastRatio(scheme.outline, scheme.surface)
                assertTrue("$mode outline on surface: $outlineRatio", outlineRatio >= 3.0)
                val tertiaryRatio = contrastRatio(scheme.onTertiary, scheme.tertiary)
                assertTrue("$mode onTertiary on tertiary: $tertiaryRatio", tertiaryRatio >= 3.0)
                val errorRatio = contrastRatio(scheme.onError, scheme.error)
                assertTrue("$mode onError on error: $errorRatio", errorRatio >= 4.5)
            }
        }
    }

    /**
     * Income ink follows the same rule as expense: the emerald/primary fill is tuned for
     * bars and arcs. Soft Light's beige surfaceVariant took it to 4.46:1 as text.
     */
    @Test
    fun financeIncomeText_passesAaInEveryTheme() {
        for (mode in ThemeMode.entries) {
            val scheme = colorSchemeFor(mode, systemDark = false)
            val surfaces = listOf(scheme.surface, scheme.surfaceVariant, scheme.background)
            val ink = ensureAaTextColor(incomeFillFor(scheme), surfaces)
            for (surface in surfaces) {
                val ratio = contrastRatio(ink, surface)
                assertTrue("$mode income text on $surface: $ratio", ratio >= AA_TEXT_CONTRAST)
            }
        }
    }

    /** Destructive confirm buttons put a white label on the error fill; it must read in every theme. */
    @Test
    fun destructiveButtonLabel_passesAaInEveryTheme() {
        for (mode in ThemeMode.entries) {
            for (systemDark in listOf(false, true)) {
                val fill = destructiveFillFor(colorSchemeFor(mode, systemDark))
                val ratio = contrastRatio(androidx.compose.ui.graphics.Color.White, fill)
                assertTrue("$mode (systemDark=$systemDark) white on destructive fill: $ratio", ratio >= AA_TEXT_CONTRAST)
                assertTrue("$mode destructive fill should stay red, was $fill", fill.red > fill.green && fill.red > fill.blue)
            }
        }
    }

    /**
     * The add button's "+" sits on the income fill. Hard-coded white was 1.8–2.5:1 on the
     * dark themes' bright greens/accents; the picked ink must clear AA in every theme.
     */
    @Test
    fun addButtonIcon_onIncomeFill_passesAaInEveryTheme() {
        for (mode in ThemeMode.entries) {
            for (systemDark in listOf(false, true)) {
                val fill = incomeFillFor(colorSchemeFor(mode, systemDark))
                val ratio = contrastRatio(readableInkOn(fill), fill)
                assertTrue("$mode (systemDark=$systemDark) add icon on $fill: $ratio", ratio >= AA_TEXT_CONTRAST)
            }
        }
    }

    @Test
    fun lightTheme_addButtonIcon_staysWhite() {
        val fill = incomeFillFor(colorSchemeFor(ThemeMode.LIGHT, systemDark = false))
        assertTrue(readableInkOn(fill) == androidx.compose.ui.graphics.Color.White)
    }

    @Test
    fun allSchemes_secondaryContainer_clearsAaAndNeverUsesStockPurple() {
        val stockDarkPurple = androidx.compose.ui.graphics.Color(0xFF4A4458)
        val stockLightPurple = androidx.compose.ui.graphics.Color(0xFFE8DEF8)
        for (mode in ThemeMode.entries) {
            for (systemDark in listOf(false, true)) {
                for (highContrast in listOf(false, true)) {
                    val scheme = colorSchemeFor(mode, systemDark, highContrast)
                    assertTrue(
                        "$mode (dark=$systemDark, hc=$highContrast) leaked stock M3 purple secondaryContainer",
                        scheme.secondaryContainer != stockDarkPurple && scheme.secondaryContainer != stockLightPurple,
                    )
                    val ratio = contrastRatio(scheme.onSecondaryContainer, scheme.secondaryContainer)
                    val min = if (highContrast) 7.0 else AA_TEXT_CONTRAST
                    assertTrue(
                        "$mode (dark=$systemDark, hc=$highContrast) onSecondaryContainer contrast: $ratio",
                        ratio >= min,
                    )
                }
            }
        }
    }

    private fun blendOnWhite(foreground: androidx.compose.ui.graphics.Color, alpha: Float): androidx.compose.ui.graphics.Color {
        val a = alpha.coerceIn(0f, 1f)
        return androidx.compose.ui.graphics.Color(
            red = 1f * (1f - a) + foreground.red * a,
            green = 1f * (1f - a) + foreground.green * a,
            blue = 1f * (1f - a) + foreground.blue * a,
            alpha = 1f,
        )
    }

    private fun contrastRatio(foreground: androidx.compose.ui.graphics.Color, background: androidx.compose.ui.graphics.Color): Double {
        val l1 = relativeLuminance(foreground)
        val l2 = relativeLuminance(background)
        val lighter = maxOf(l1, l2)
        val darker = minOf(l1, l2)
        return (lighter + 0.05) / (darker + 0.05)
    }

    private fun relativeLuminance(color: androidx.compose.ui.graphics.Color): Double {
        fun channel(c: Float): Double {
            return if (c <= 0.03928) c / 12.92 else Math.pow(((c + 0.055) / 1.055), 2.4)
        }
        val r = channel(color.red)
        val g = channel(color.green)
        val b = channel(color.blue)
        return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
}
