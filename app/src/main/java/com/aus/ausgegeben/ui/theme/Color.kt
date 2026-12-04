package com.aus.ausgegeben.ui.theme

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp

// ── DESIGN TOKENS (synced with design-tokens.json) ──────────────────────────
object AppColors {
    /** Default Dark slate obsidian canvas (distinct from pure black AMOLED) */
    val Background = Color(0xFF0B0D10)

    /** Primary Material Island — Deep slate surface */
    val CardSurface = Color(0xFF12151A)
    
    /** Secondary Material — Inner blocks */
    val InnerSurface = Color(0xFF1B2028)

    /** Hairline divider/border on dark surfaces */
    val CardBorder = Color(0x2E5E697D)

    /** Semantic financial accents */
    val Expense = Color(0xFFFB7185) // Coral (dark)
    val ExpenseLight = Color(0xFFC81E45) // Deep crimson-rose (light, >= 5.6:1 on white)
    val Income = Color(0xFF10B981)  // Emerald (dark)
    val Transfer = Color(0xFF94A3B8)

    val Accent = Color(0xFFF8FAFC)
    val OnAccent = Color(0xFF0B0D10)

    /** Interactive Layer States */
    val NumpadPress = Color(0x1AFFFFFF)
    val DisabledSurface = Color(0xFF18181B)
    val DisabledContent = Color(0xFF52525B)

    val OnBackground = Color(0xFFF8FAFC)
    /** Metadata / Secondary Labels: Muted Slate */
    val OnSurfaceVariant = Color(0xFFA8B0BC)
}

// ── Palette aliases ───────────────────────────────────────────────────────────
val BackgroundDark = AppColors.Background
val SurfaceDark = AppColors.CardSurface
val InnerSurfaceDark = AppColors.InnerSurface
val SurfaceBorderDark = AppColors.CardBorder

val AccentCoral = AppColors.Expense
val IncomeGreen = AppColors.Income
val TransferGray = AppColors.Transfer

val OnBackgroundDark = AppColors.OnBackground
val OnSurfaceDark = Color(0xFFF8FAFC)
val OnSurfaceVariantDark = AppColors.OnSurfaceVariant

val BackgroundLight = Color(0xFFFFFFFF)
val SurfaceLight = Color(0xFFFFFFFF)
val SurfaceVariantLight = Color(0xFFF4F5F7)
val OutlineLight = Color(0xFF8B93A1)
val SurfaceBorderLight = Color(0xFFD5D9E0)
val OnBackgroundLight = Color(0xFF0F172A)
val OnSurfaceLight = Color(0xFF0F172A)
val OnSurfaceVariantLight = Color(0xFF475569)

val IncomeGreenLight = Color(0xFF157A3A)
val TransferGrayLight = Color(0xFF475569)
/** Budget "approaching the limit" amber; fill & light-surface AA sibling. */
val WarningAmber = Color(0xFFF59E0B)
val WarningAmberLight = Color(0xFFB45309)
val SystemViolet = Color(0xFF8B5CF6)

val ShadowDark = Color(0x80000000)
val ShadowLight = Color(0x1A0F172A)

val FocusRing = Color(0xFF60A5FA)
val FocusRingLight = Color(0xFF1D4ED8)
val ChartStrokeWidth = 6.dp
