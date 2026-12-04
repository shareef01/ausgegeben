# Accessibility Verification & Standards (WCAG 2.2 AA / AAA)

## 1. Automated Contrast Compliance

Every color palette across both platforms is enforced by automated contrast tests:

- **Web (`web/src/theme/tokens.test.ts` — 13 tests):**
  - Verifies exact parity with root `design-tokens.json`.
  - Asserts `>= 4.5:1` (WCAG 2.2 AA normal text) for `onBackground`, `onSurface`, `onSurfaceVariant`, `primary`, `incomeText`, `expenseText`, `transferText`, and `warningText` on all standard palettes.
  - Asserts `>= 3.0:1` (WCAG 2.2 SC 1.4.11 Non-Text Contrast) for `outline`, `income`, `expense`, and `transfer` strokes/fills across all palettes.
  - Asserts `>= 7.0:1` (WCAG AAA) text contrast and `>= 4.5:1` border contrast on `high_contrast_light` and `high_contrast_dark`.
  - Verifies `sunset` income (green-dominant) and expense (red-dominant) remain visually distinct.
- **Android (`app/src/test/java/com/aus/ausgegeben/ui/theme/ThemeContrastTest.kt`):**
  - Verifies AA text contrast (`>= 4.5:1`), AA 1.4.11 non-text contrast (`>= 3.0:1`), and AAA (`>= 7.0:1`) high-contrast schemes across all Material 3 palettes.

## 2. Keyboard Navigation, Focus & Screen Readers (Web)

- **Landmarks & skip link:** Every view—including `PreferencesRecoveryView`—provides a `<main>` landmark; `MainShell` exposes a skip-to-content link targeting `#app-main`.
- **Global shortcuts:** `n` (new transaction), `/` (focus search), `p` (toggle privacy mode), `1`/`2`/`3` (switch tabs) — safely ignored when focus is inside an input, textarea, select, contentEditable element, or open modal.
- **Category grid arrow navigation:** `AddTransactionView` supports Arrow Left/Right/Up/Down navigation across category buttons.
- **Form semantics:** Fixed invalid `<div>`-in-`<label>` nesting in `SettingsView`, added `<form onSubmit>` in `RecurringEditor`, added `aria-pressed` on `AuthView` password toggle and header Privacy toggle, added `role="alert"` and per-field `aria-invalid` in `CategoryBudgets`, and replaced ambiguous `'?'` category fallbacks with localized text.
- **Forced colors & reduced motion:** `@media (forced-colors: active)` outlines all surfaces, inputs, and active navigation states; `prefers-reduced-motion: reduce` disables chart/transition animations.
- **Orientation (WCAG 1.3.4):** Removed `orientation: 'portrait'` restriction from `web/vite.config.ts` manifest.

## 3. TalkBack, Touch Targets & Dynamic Scaling (Android)

- **Touch targets:** Raised `ObsidianKey` numeric keypad buttons and interactive controls to `48.dp` minimum (`Role.Button` + explicit `onLongClickLabel`).
- **TalkBack descriptions:**
  - Appended category names to Move Up / Move Down / Edit / Delete icon buttons in `CategoryScreen` and `CategoryManageSheet`.
  - Added dynamic financial summary `contentDescription` on `IncomeExpenseOverviewChart` and `CashFlowChart`.
  - Updated `AuthScreen` password toggle to announce dynamic `"Show password"` / `"Hide password"`.
  - Replaced `"Cancel"` close description on `RecurringManagerSheet` with `"Close"`.
  - Added visible labels to both `MainBottomBar` and `MainNavigationRail`.
- **Dynamic font scaling & narrow viewports:** `NameAmountLayout` and `FlowRow` prevent narrow-screen text squeezing in `CategoryBudgetProgressSection`, `CategoryMetricRow`, and `CategoryMoversCard`; `SelectionSheetContent` and `OnboardingPageContent` scroll vertically at large font sizes.

## 4. Untested Manual Assistive-Technology Checks

- Live TalkBack swipe-order walkthrough on a physical Android device and VoiceOver/NVDA live walkthrough on desktop/iOS Safari were not executed in this headless Linux environment and remain recommended before store/public release.
