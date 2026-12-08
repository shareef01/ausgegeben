# UI/UX & Accessibility Audit

> Exhaustive source-level audit of every screen, modal, component, and state across Web PWA (`web/src/`) and Android Compose (`app/src/main/java/com/aus/ausgegeben/ui/`).

## Severity Classification
- **P0:** Financial inaccuracies, security vulnerabilities, data loss, or critical failures.
- **P1:** Major usability, accessibility, or interaction defects.
- **P2:** Meaningful visual, hierarchy, or experience improvements.
- **P3:** Minor polish.

---

## 1. Verified Defects — Web PWA (`web/src/`)

| ID | Sev | File & Location | Defect & User Impact | Fix Applied | Status |
|---|---|---|---|---|---|
| WEB-01 | **P1** | `web/src/theme/index.css` (`.toast-host`) | `.toast-host` had `z-index: 100` while modals used `z-index: 200`, hiding validation/save/undo toasts behind open dialogs. | Raised `.toast-host` to `z-index: 260`. | **Fixed** |
| WEB-02 | **P1** | `web/src/theme/oled.css` | Forced low-contrast balance/stat color overrides on OLED theme, regressing WCAG AA text contrast. | Replaced with AA-verified `--color-income-text` / `--color-expense-text` tokens. | **Fixed** |
| WEB-03 | **P1** | `web/src/theme/tokens.ts` | `sunset` palette mapped both income and expense to warm orange/coral hues (hue collision); several light/dark outlines fell below WCAG 1.4.11 (`3.0:1`); light expense/warning inks were borderline AA. | Set `sunset.income` to emerald `#34D399`, raised all 11 palette outlines `≥ 3.0:1`, deepened light expense `#C81E45` & warning `#B45309`, added High Contrast Light/Dark (`≥ 7:1`). | **Fixed & Tested** |
| WEB-04 | **P1** | `web/src/views/RecordView.tsx` | Top-category footnote calculated against `thisMonthExpenses` regardless of selected reporting period, showing mismatched data when viewing past months or All Time. | Switched calculation to active period `vm.summaryExpenses` and wired click-to-filter drill-down. | **Fixed** |
| WEB-05 | **P1** | `web/src/theme/pages.css`, `hooks/useFitsViewport.ts` | Desktop sticky record summary offset overlapped fixed 64px header; `.add-txn__amount:focus-within` used hardcoded glow instead of `--color-focus`; `.insights-movers-card__row` overflowed at 320px. | Corrected `--record-sticky-offset: 64px`, `[data-sticky] top: 76px`, `useFitsViewport` margin `96`, `--color-focus` outline, and flex-wrap on movers rows. | **Fixed** |
| WEB-06 | **P1** | `web/src/views/SettingsView.tsx` | Invalid HTML nesting (`<div>` inside `<label>`) on toggle rows broke strict accessibility tree semantics. | Replaced inner `<div>` with block-styled `<span>` elements. | **Fixed** |
| WEB-07 | **P1** | `web/src/components/RecurringEditor.tsx` | Modal used `<div>` instead of `<form>`, preventing Enter-key submission. | Wrapped body/footer in `<form onSubmit>` with `type="submit"` primary CTA. | **Fixed** |
| WEB-08 | **P1** | `web/src/views/InsightsView.tsx` (`CategoryCard`) | Category breakdown rows lacked interactive drill-down and used `'?'` fallback for unknown category; percentages hardcoded `.toFixed()` dot decimals in German locale. | Made category & mover rows interactive drill-down buttons into Record, replaced `'?'` with localized `recordUnknownCategory`, and formatted percentages with `Intl.NumberFormat`. | **Fixed** |
| WEB-09 | **P1** | `web/src/components/CategoryBudgets.tsx` | Native `<progress>` rendered inconsistently across browsers; error messages lacked `role="alert"` and per-field `aria-invalid`. | Replaced with accessible `role="progressbar"` bar, added `role="alert"`, per-field `aria-invalid`, and `#settings-category-budgets` scroll anchor. | **Fixed** |
| WEB-10 | **P1** | `web/vite.config.ts` & `MainShell.tsx` | `registerType: 'prompt'` had no client registration, so PWA updates never prompted users to reload; `orientation: 'portrait'` violated WCAG 1.3.4. | Added `PwaUpdateBanner` wired to `virtual:pwa-register` (deferring reload during queued writes/critical ops) and removed `orientation: 'portrait'`. | **Fixed** |
| WEB-11 | **P2** | `web/src/i18n/index.ts`, `de.ts`, `SettingsBackup.tsx` | Interpolation used `.replace()` (only first occurrence); German copy mixed formal "Sie" and informal "Du"; backup errors leaked raw English strings (`malformed`, `FINGERPRINT_MISMATCH`, `failed`). | Switched to `.replaceAll()`, unified German informal tone, localized all backup error fallbacks. | **Fixed** |
| WEB-12 | **P2** | `web/src/views/CategoriesView.tsx` & `pages.css` | Swatch checkmarks hardcoded `#1c1c22` (low contrast on dark swatches); buttons applied `.toLowerCase()`. | Set `--swatch-ink` via `contrastOn(color)` and removed `.toLowerCase()` transforms. | **Fixed** |
| WEB-13 | **P2** | `web/src/views/AuthView.tsx`, `PreferencesRecoveryView.tsx` | Password toggle lacked `aria-pressed`; recovery screen lacked `<main>` landmark. | Added `aria-pressed={showPassword}` and `<main>` landmark. | **Fixed** |

---

## 2. Verified Defects — Android Compose (`app/src/main/java/com/aus/ausgegeben/`)

| ID | Sev | File & Location | Defect & User Impact | Fix Applied | Status |
|---|---|---|---|---|---|
| AND-01 | **P0** | `ui/SettingsScreen.kt` (`SettingsSwitchRow`) | Checked Material 3 `Switch` thumb used primary color on primary track, rendering the thumb invisible. | Set `checkedThumbColor = contrastColorOn(MaterialTheme.colorScheme.primary)` and accessible unchecked border. | **Fixed** |
| AND-02 | **P0** | `util/CurrencyUtils.kt` | `formatAmount` defaulted `showSymbol = false`, omitting currency symbols across 46 UI sites. | Changed default to `showSymbol = true` while preserving explicit `false` parity callers. | **Fixed & Tested** |
| AND-03 | **P0** | `ui/AddExpenseViewModel.kt` | `baseline` and `editingOriginal` were declared below `init { restoreDraft() }`, causing Kotlin property initialization to overwrite restored edit state; `persistDraft` also cleared `KEY_CATEGORY_ID` before categories loaded. | Moved `baseline`, `editLoadJob`, and `editingOriginal` above `init`; added `pendingRestoredCategoryId`. | **Fixed & Tested** |
| AND-04 | **P1** | `ui/components/MainBottomBar.kt` | Bottom navigation and navigation rail displayed icons only with no visible labels. | Added visible labels on both `MainBottomBar` and `MainNavigationRail`, plus wide-rail Add FAB. | **Fixed** |
| AND-05 | **P1** | `ui/AddTransactionScreen.kt` | Double `.statusBarsPadding()`, missing `.imePadding()` / `.navigationBarsPadding()`, sub-48dp keypad keys (`ObsidianKey`), and single-tap on amount display accidentally cleared the entire entry. | Removed double top inset, added IME + nav bar padding, raised keypad keys to `48.dp` with `Role.Button` & theme surfaces, replaced tap-to-clear with explicit Clear button, and localized currency prefix/suffix. | **Fixed** |
| AND-06 | **P1** | `ui/RecordScreen.kt` | Sorting by Amount kept sticky day headers (breaking chronological grouping); filter modal used unstyled defaults; search/filter expand state lost on rotation. | Rendered flat list when sorting by Amount, styled Filter `ModalBottomSheet` with `FlowRow` chips & insets, switched toggles to `rememberSaveable`, added `"Pending sync"` badge on pending rows. | **Fixed** |
| AND-07 | **P1** | `ui/BillsScreen.kt` & `ui/components/Charts.kt` | Duplicate `InsightsStatGrid` repeated totals directly below `IncomeExpenseOverviewChart`; donut arcs drew phantom `0.5°` zero slices & neon halos; CashFlowChart lacked 0-baseline anchor, single-point marker, and series filter. | Unified overview inside `IncomeExpenseOverviewChart` (with Savings Rate & upcoming split), fixed donut math to sum to 100%, added CashFlowChart 0-baseline + series filters + hoisted `Path` allocations, and wired interactive category drill-down to Record. | **Fixed** |
| AND-08 | **P1** | `ui/CategoryBudgetSection.kt` | Unstyled `ModalBottomSheet` without IME/nav insets; showed red validation error immediately on opening an unconfigured budget; header row squeezed long names beside 7-digit limits. | Applied `appSheetContainerColor()` / `AppSheetShape` / insets, added per-field touched validation, switched header to `NameAmountLayout`. | **Fixed** |
| AND-09 | **P1** | `ui/SettingsScreen.kt` (`SelectionSheetContent`) | Theme selection sheet with 10 themes had no `verticalScroll`, clipping lower themes on compact screens or landscape; swatches lacked border separation. | Added `verticalScroll` + `navigationBarsPadding()` + hairline swatch border + High Contrast & Privacy Mode switches. | **Fixed** |
| AND-10 | **P1** | `ui/components/CategoryEditor.kt` & `CategoryScreen.kt` | `CategoryManageSheet` did not filter by `transactionType` (mismatching move boundaries); `CategoryScreen` checked `categories.isEmpty()` instead of `categoriesByType.isEmpty()`; row action buttons had generic TalkBack labels; `IconPickerGrid` used white borders invisible in light themes. | Filtered & sorted by `transactionType`, fixed empty check, appended category name to TalkBack labels, used `onSurface` / `appDividerColor()` borders, added `.imePadding()`. | **Fixed** |
| AND-11 | **P1** | `ui/AuthScreen.kt`, `OnboardingScreen.kt`, `RecurringManager.kt` | `AuthScreen` lacked `BackHandler`, IME `Next`/`Done`, and dynamic show/hide password labels; `OnboardingScreen` hardcoded `AccentCoral` and lacked scroll/insets; `RecurringManager` rendered `"Every 1 Months"`, reversed `Spacer` inset modifier order, and fell back to `"Recurring"` for orphan categories. | Fixed all defects across all 3 screens and added `values-night/themes.xml` + `enableOnBackInvokedCallback="true"`. | **Fixed** |
| AND-12 | **P2** | Multiple screens + `strings.xml` / `values-de/strings.xml` | 15+ `.uppercase()` calls & 5 ALL-CAPS strings degraded German readability; German strings mixed Sie/Du. | Removed forced `.uppercase()`, fixed ALL-CAPS resources, unified German informal tone. | **Fixed** |

---

## 3. Product Enhancements Delivered Beyond Defect Fixes

- **Transaction Entry Acceleration (Web):** Minor-unit arithmetic expressions (`12.50 + 4.20`, `30 / 2`) with live preview, `sessionStorage` draft persistence, quick Today/Yesterday chips, Recent Categories row + arrow-key grid navigation, Recent Notes chips, soft duplicate detection warning, **Save & add another**, and post-save **Undo** toast.
- **Dashboard & Analytics Clarity (Web + Android):** Upcoming scheduled bills card (next 30d, Web), Savings Rate KPI, interactive category drill-down from Insights & Record footnotes into filtered Record history, CashFlowChart series toggles (`Both` / `Expenses` / `Income`), and Privacy Mode masking across every primary view.
- **Accessibility & Power-User Controls:** High Contrast Light/Dark modes (AAA text), Web global keyboard shortcuts (`n`, `/`, `p`, `1`/`2`/`3`), per-tab scroll position restoration, and active-filter summary chips on collapsed mobile filters.
