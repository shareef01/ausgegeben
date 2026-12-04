# Ausgegeben Design System

> Shared, framework-independent design tokens and cross-platform guidelines for Ausgegeben (Web PWA + Android Jetpack Compose).

## 1. Design Identity & Principles

Ausgegeben adopts a calm, precision-focused personal finance identity inspired by high-craft fintech tools (Copilot Money, Monarch Money, Revolut, Apple Wallet, Actual Budget) without copying any single product:

- **Financial clarity first:** Net cash flow, income, spending, and budget utilization are immediately legible without decorative gradients, neon glow halos, or visual clutter.
- **Precision typography:** Monetary values always render with tabular lining numerals (`font-variant-numeric: tabular-nums` on Web; `fontFeatureSettings = "tnum"` on Android) and typographic minus signs (`−`) for exact vertical alignment.
- **Accessible by default:** Every theme palette satisfies WCAG 2.2 AA (`≥ 4.5:1`) for normal text and WCAG 1.4.11 (`≥ 3.0:1`) for non-text outlines, borders, and chart fills. High Contrast Light and High Contrast Dark target AAA (`≥ 7.0:1`) text contrast.
- **Color is never the sole carrier of meaning:** Financial states combine semantic color, explicit sign (`+` / `−`), labels (`Spent`, `Earned`, `Anticipated`, `Upcoming`), and directional icons.
- **Native conventions respected:** Web uses an adaptive desktop top navigation + mobile floating pill navigation; Android uses Material 3 bottom navigation on compact screens and a navigation rail with integrated FAB on wide screens.

## 2. Shared Token Source (`design-tokens.json`)

The canonical token definitions live in [`design-tokens.json`](../design-tokens.json) at the repository root and are consumed/verified by:

- **Web:** `web/src/theme/tokens.ts`, `web/src/theme/index.css`, `web/src/theme/premium.css`, `web/src/theme/oled.css`, verified automatically by `web/src/theme/tokens.test.ts`.
- **Android:** `app/src/main/java/com/aus/ausgegeben/ui/theme/DesignTokens.kt`, `Color.kt`, `ThemePalettes.kt`, `AppTheme.kt`, `Theme.kt`, verified automatically by `app/src/test/java/com/aus/ausgegeben/ui/theme/ThemeContrastTest.kt`.

### 2.1 Spacing & Layout Tokens

| Token | Value | Usage |
|---|---|---|
| `xxs` / `xs` / `sm` | `4px` / `8px` / `12px` | Tight gaps, chip gaps, compact rows |
| `md` / `lg` / `xl` | `16px` / `20px` / `24px` | Card padding, page gutters, section rhythm |
| `xxl` / `xxxl` | `32px` / `48px` | Major section breaks, modal footers |
| Touch target minimum | `48px` (`48.dp`) | Icon buttons, keypad keys, radio/checkbox rows |
| Breakpoints (Web) | `480px` / `768px` / `1024px` / `1280px` | Compact mobile, tablet/rail transition, desktop split, wide container (`max-width: 1120px`) |

### 2.2 Corner Radii & Elevation

| Token | Value | Usage |
|---|---|---|
| `sm` / `interactive` | `10px` / `12px` | Inputs, filter chips, segmented pills, action buttons |
| `md` / `card` | `14px` / `16px` | Primary cards, summary hero, modal sheets |
| `sheet` | `24px` | Bottom sheets (`AppSheetShape`) |
| `pill` | `9999px` | Status badges, nav pills, category pills |

Flat structural separation (`1px` semantic `--surface-border` / `appDividerColor()`) replaces decorative neon drop shadows and heavy glow halos.

### 2.3 Typography & Monetary Alignment

- **Web font stack:** `'Inter', 'SF Pro Display', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif`.
- **Sentence case discipline:** Section titles, stat labels, action buttons, and dialog CTAs use sentence case (eliminating forced `.uppercase()` / `.toLowerCase()` transforms that broke German capitalization and reduced scannability).
- **Monetary rules:**
  - Currency symbol always displayed by default (`CurrencyUtils.formatAmount(..., showSymbol = true)` on Android, `formatAmount` on Web).
  - Locale-consistent decimal & grouping separators (`en` → `€1,234.56`; `de` → `1.234,56 €`).
  - Privacy mode masks monetary figures visually (`•••••`) across dashboard, transaction rows, charts, budgets, and insights without altering underlying data.

## 3. Color Palettes & Semantic Financial Tokens

Ausgegeben supports 10 cloud-synced theme modes (`system`, `light`, `dark`, `amoled`, `midnight`, `ocean`, `forest`, `sunset`, `lavender`, `soft_light`) plus 2 local-device-only high-contrast palettes (`high_contrast_light`, `high_contrast_dark`) that automatically activate when the user enables **High contrast** in Settings or when the OS advertises `prefers-contrast: more`.

> **Firestore schema compatibility:** `firestore.rules` validates `themeMode` against the 10 existing enum values. Keeping `highContrast` and `privacyMode` as local-device preferences (`localStorage` on Web, `DataStore` on Android) guarantees zero breaking changes for older clients and live Firestore rules.

### Key Palette Refinements Shipped

| Area | Before | After |
|---|---|---|
| Dark vs AMOLED distinction | Both used `#000000` background | Dark uses `#0B0D10` / `#12151A` elevated obsidian; AMOLED uses true `#000000` / `#0A0B0E` |
| Sunset income vs expense | Both warm coral/orange (hue collision) | Income uses distinct emerald `#34D399`; expense remains `#FF7A85` |
| Light expense & warning ink | `#E11D48` / `#D97706` (borderline on light surfaces) | Deepened to `#C81E45` (expense text) and `#B45309` (warning text) for AA compliance |
| Non-text outlines (WCAG 1.4.11) | Multiple dark/light outlines `< 3.0:1` | Raised across all 11 palettes (`dark.outline: #5E697D`, `amoled.outline: #646D7A`, etc.) to `≥ 3.0:1` |
| OLED CSS overrides | Forced white text/low-contrast overrides | Removed; relies on AA-verified semantic text tokens |
| Checked Android Switch thumb | Primary-on-primary (invisible thumb) | Uses `contrastColorOn(MaterialTheme.colorScheme.primary)` |

## 4. Motion, Focus & Accessibility Tokens

- **Focus rings:** Dedicated `--color-focus` (Web) and `FocusRingLight` / `FocusRingDark` (Android), rendered at `2px` (`3px` in High Contrast) with `2px` offset.
- **Reduced motion:** Honors `prefers-reduced-motion: reduce` (Web) and `rememberReduceMotion()` (Android), snapping chart reveals and entrance transitions immediately.
- **Forced colors:** `@media (forced-colors: active)` rules ensure cards, inputs, chips, and active navigation states remain clearly outlined in Windows High Contrast Mode.
