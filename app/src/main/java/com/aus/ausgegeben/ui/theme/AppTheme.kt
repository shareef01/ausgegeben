package com.aus.ausgegeben.ui.theme

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.material3.ColorScheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.TextFieldColors
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.text.TextStyle

/** Whether the active Material color scheme is a dark theme. */
@Composable
fun isAppDarkTheme(): Boolean =
    MaterialTheme.colorScheme.background.luminance() < 0.5f

@Composable
fun appBorderColor(): Color =
    if (isAppDarkTheme()) AppColors.CardBorder else SurfaceBorderLight

@Composable
fun appDividerColor(): Color =
    if (isAppDarkTheme()) AppColors.CardBorder else OutlineLight.copy(alpha = 0.6f)

/** Secondary labels, timestamps — use each palette's onSurfaceVariant */
@Composable
fun readableSecondaryColor(): Color =
    MaterialTheme.colorScheme.onSurfaceVariant

/** Bottom nav / tabs — inactive but still AA readable (never washed below 4.5:1) */
@Composable
fun navigationInactiveColor(): Color =
    MaterialTheme.colorScheme.onSurfaceVariant

/** Decorative tints for grouped settings rows — theme-aware, not hardcoded hex */
@Composable
fun settingsIconTintAccent(): Color = MaterialTheme.colorScheme.tertiary

@Composable
fun settingsIconTintMuted(): Color = readableSecondaryColor()

@Composable
fun settingsDestructiveColor(): Color = financeExpenseTextColor()

@Composable
fun financeIncomeColor(): Color = incomeFillFor(MaterialTheme.colorScheme)

/** [financeIncomeColor] for a given scheme; plain so the contrast tests can use it too. */
internal fun incomeFillFor(scheme: ColorScheme): Color {
    if (scheme.background.luminance() >= 0.5f) {
        return if (scheme.onBackground == Color.Black && scheme.outline == Color(0xFF40404A)) {
            Color(0xFF005A2B)
        } else {
            IncomeGreenLight
        }
    }
    // High-contrast dark & sunset/midnight use distinct emerald-green for income so warm accents never collide with coral expenses.
    if (scheme.background == Color.Black && scheme.outline == Color(0xFFA8A8B8)) return Color(0xFF4ADE80)
    if (scheme.background == Color(0xFF190B10) || scheme.background == Color(0xFF070B1A)) return Color(0xFF34D399)
    val primary = scheme.primary
    return if (primary.luminance() > 0.82f) IncomeGreen else primary
}

@Composable
fun financeExpenseColor(): Color = MaterialTheme.colorScheme.error

/**
 * AA-safe sibling of [financeExpenseColor] for text and icon tints.
 *
 * Fills, progress tracks and chart strokes must keep using [financeExpenseColor]
 * so the visualisation stays on-brand; anything that renders the coral *as ink*
 * on a surface uses this instead. In dark themes the brand coral already passes,
 * so the value is returned unchanged there.
 */
@Composable
fun financeExpenseTextColor(): Color =
    ensureAaTextColor(base = MaterialTheme.colorScheme.error, backgrounds = textSurfaces())

/**
 * Ink-safe sibling of [financeIncomeColor]; see [financeExpenseTextColor]. Only Soft Light's
 * beige surfaceVariant pushes the green below AA, so elsewhere this returns the fill unchanged.
 */
@Composable
fun financeIncomeTextColor(): Color =
    ensureAaTextColor(base = financeIncomeColor(), backgrounds = textSurfaces())

/** Budget "warning" / "limit reached" fill: progress bars and tinted badges. */
@Composable
fun financeWarningColor(): Color =
    if (isAppDarkTheme()) WarningAmber else WarningAmberLight

/**
 * Ink-safe sibling of [financeWarningColor]. The amber is about 2:1 on every light surface,
 * so warning labels darken to a readable amber there; dark themes keep the fill.
 */
@Composable
fun financeWarningTextColor(): Color =
    ensureAaTextColor(base = financeWarningColor(), backgrounds = textSurfaces())

/**
 * Fill for destructive confirm buttons, which carry a white label. The brand coral is
 * about 2.6:1 under white (2.3:1 in the dark themes), so the fill darkens until the label
 * clears AA. Themes whose red already passes (Lavender, Soft Light) keep it unchanged.
 */
@Composable
fun destructiveButtonColor(): Color = destructiveFillFor(MaterialTheme.colorScheme)

/** [destructiveButtonColor] for a given scheme; plain so the contrast tests can use it too. */
internal fun destructiveFillFor(scheme: ColorScheme): Color =
    ensureAaTextColor(base = scheme.error, backgrounds = listOf(Color.White))

/** Surfaces finance text can sit on; the text variants must clear AA on all of them. */
@Composable
private fun textSurfaces(): List<Color> = listOf(
    MaterialTheme.colorScheme.surface,
    MaterialTheme.colorScheme.surfaceVariant,
    MaterialTheme.colorScheme.background,
)

@Composable
fun financeTransferColor(): Color =
    if (isAppDarkTheme()) TransferGray else TransferGrayLight

@Composable
fun inputFocusedBorderColor(): Color =
    if (isAppDarkTheme()) FocusRing else FocusRingLight

@Composable
fun inputUnfocusedBorderColor(): Color = MaterialTheme.colorScheme.outline

/** Subtle glass card fill used on summary / auth / bills surfaces */
@Composable
fun appGlassBase(): Color =
    if (isAppDarkTheme()) Color.White.copy(alpha = 0.03f) else Color.Black.copy(alpha = 0.03f)

/**
 * Opaque elevated surface for dialogs / popovers that float above content.
 */
@Composable
fun appElevatedSurface(): Color {
    val scheme = MaterialTheme.colorScheme
    return if (isAppDarkTheme()) {
        Color.White.copy(alpha = 0.06f).compositeOver(scheme.surface)
    } else {
        scheme.surface
    }
}

/** Modal bottom sheets — match screen background for seamless lift */
@Composable
fun appSheetContainerColor(): Color = MaterialTheme.colorScheme.background

/** Consistent dim behind modal sheets */
@Composable
fun appSheetScrimColor(): Color =
    Color.Black.copy(alpha = if (isAppDarkTheme()) 0.55f else 0.45f)

/** Shared outlined field styling for auth, settings, and record search */
@Composable
fun appTextFieldColors(accent: Color = MaterialTheme.colorScheme.primary): TextFieldColors =
    OutlinedTextFieldDefaults.colors(
        focusedBorderColor = accent.copy(alpha = 0.55f),
        unfocusedBorderColor = appBorderColor().copy(alpha = 0.45f),
        disabledBorderColor = appBorderColor().copy(alpha = 0.25f),
        focusedContainerColor = appGlassBase(),
        unfocusedContainerColor = appGlassBase(),
        disabledContainerColor = appGlassBase(),
        cursorColor = accent,
        focusedLabelColor = accent,
        unfocusedLabelColor = readableSecondaryColor(),
        disabledLabelColor = readableSecondaryColor().copy(alpha = 0.5f),
        focusedLeadingIconColor = accent,
        unfocusedLeadingIconColor = navigationInactiveColor(),
        disabledLeadingIconColor = navigationInactiveColor().copy(alpha = 0.4f),
        focusedTrailingIconColor = accent,
        unfocusedTrailingIconColor = navigationInactiveColor(),
        focusedTextColor = MaterialTheme.colorScheme.onSurface,
        unfocusedTextColor = MaterialTheme.colorScheme.onSurface,
        unfocusedPlaceholderColor = readableSecondaryColor().copy(alpha = 0.7f),
    )

/**
 * Readable foreground on arbitrary filled button/chip backgrounds.
 * Picks dark or white by WCAG contrast (not a luminance gate — mid pinks
 * like expense rose fail with white ink).
 */
fun contrastRatio(a: Color, b: Color): Float {
    val lighter = maxOf(a.luminance(), b.luminance())
    val darker = minOf(a.luminance(), b.luminance())
    return (lighter + 0.05f) / (darker + 0.05f)
}

@Composable
fun contrastColorOn(fill: Color): Color = readableInkOn(fill)

/** [contrastColorOn] without composition, so the contrast tests can use it too. */
internal fun readableInkOn(fill: Color): Color {
    val dark = Color(0xFF09090B)
    val light = Color.White
    return if (contrastRatio(dark, fill) >= contrastRatio(light, fill)) dark else light
}
/** Specular edge highlight for glass cards */
@Composable
fun appSpecularBorder(): Brush = if (isAppDarkTheme()) {
    Brush.linearGradient(
        colors = listOf(Color.White.copy(alpha = 0.18f), Color.Transparent),
        start = Offset.Zero,
        end = Offset(160f, 160f),
    )
} else {
    Brush.linearGradient(
        colors = listOf(Color.Black.copy(alpha = 0.1f), Color.Transparent),
        start = Offset.Zero,
        end = Offset(160f, 160f),
    )
}

/** Unified section label style with theme-aware secondary color */
@Composable
fun sectionLabelStyle(): TextStyle = SectionLabelStyle.copy(color = readableSecondaryColor())
object AppAurora {
    @Composable
    fun background() = MaterialTheme.colorScheme.background

    @Composable
    fun brush(
        color: Color = MaterialTheme.colorScheme.primary,
        opacity: Float = if (isAppDarkTheme()) 0.12f else 0.08f,
        radius: Float = 1400f,
        center: Offset = Offset(0f, 0f),
    ): Brush {
        val reduceMotion = rememberReduceMotion()
        if (reduceMotion) {
            return Brush.radialGradient(
                colors = listOf(
                    color.copy(alpha = opacity),
                    color.copy(alpha = opacity * 0.4f),
                    Color.Transparent
                ),
                radius = radius,
                center = center
            )
        }

        // Law 5: Motion Drift - Infinite subtle movement of background glows
        val transition = rememberInfiniteTransition(label = "auroraDrift")
        
        val driftX by transition.animateFloat(
            initialValue = -120f,
            targetValue = 120f,
            animationSpec = infiniteRepeatable(
                animation = tween(22000, easing = LinearEasing),
                repeatMode = RepeatMode.Reverse
            ),
            label = "driftX"
        )
        
        val driftY by transition.animateFloat(
            initialValue = -80f,
            targetValue = 80f,
            animationSpec = infiniteRepeatable(
                animation = tween(28000, easing = LinearEasing),
                repeatMode = RepeatMode.Reverse
            ),
            label = "driftY"
        )

        return Brush.radialGradient(
            colors = listOf(
                color.copy(alpha = opacity),
                color.copy(alpha = opacity * 0.4f),
                Color.Transparent
            ),
            radius = radius,
            center = Offset(center.x + driftX, center.y + driftY)
        )
    }
}
