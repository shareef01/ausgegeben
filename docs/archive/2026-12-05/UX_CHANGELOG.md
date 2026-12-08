# UX & Engineering Changelog

## Design System & Themes
- Created framework-independent [`design-tokens.json`](../../../design-tokens.json) synchronized with Web (`web/src/theme/tokens.ts`) and Android (`ThemePalettes.kt`, `DesignTokens.kt`).
- Added local-device **High Contrast Light** and **High Contrast Dark** themes targeting WCAG AAA (`≥ 7:1` text, `≥ 4.5:1` outlines), with automatic `prefers-contrast: more` detection on Web and Settings toggles on both platforms.
- Added local-device **Privacy Mode** (`•••••` visual balance masking) across Record, Insights, Budgets, Charts, and Settings on Web (`p` shortcut + header toggle) and Android (header toggle + Settings switch).
- Distinguished **Dark** (`#0B0D10` obsidian canvas) from **AMOLED** (`#000000` pure black), eliminated neon chrome glows, resolved `sunset` income/expense hue collision (`#34D399` vs `#FF7A85`), and raised all 11 palette outlines to pass WCAG 1.4.11 (`≥ 3.0:1`).
- Removed forced `.uppercase()` / `.toLowerCase()` text transforms across both clients and unified German localization tone (informal "Du").

## Financial Correctness, Sync & Security
- Converted monthly expense aggregation and budget boundary comparisons to exact integer minor units across Web and Android (`expenseRepository.ts`, `AppRepository.kt`, `categoryBudgets.ts`, `BillsScreen.kt`, `InsightsStrip.kt`).
- Fixed Android `CurrencyUtils.formatAmount` default `showSymbol = true` so currency symbols appear consistently across all screens.
- Fixed Android `PreferencesCloudSync` new-account snapshot listener deadlock (`MetadataChanges.INCLUDE`), added `authoritativeRead` and forward-compatibility raw `updatedAt` guards on both clients.
- Fixed `restoredCategoryRevision` monotonicity (`> 0` and `>= existingRevision`) across Web & Android backup merge and replace.
- Isolated Android `AuthRepository.signOut()` cache/state cleanup in `NonCancellable` independent blocks.
- Hardened Web & Android CSV formula-injection escaping against leading whitespace and leading `\n`.
- Fixed Android `AddExpenseViewModel` process-death restoration (moved `baseline`/`editingOriginal` above `init { restoreDraft() }` and added `pendingRestoredCategoryId`) and enforced `< 1e9` amount upper bound.
- Eliminated Web 4-second offline edit/delete stall (`graceMs = 0` when offline) and exposed Android per-row `"Pending sync"` badges + failed queued-write snackbars.

## Transaction Entry, Dashboard, History & Insights
- **Web Transaction Entry:** Added minor-unit arithmetic expressions (`12.50 + 4.20`, `30 / 2`) with live preview, UID-scoped `sessionStorage` draft preservation, Today/Yesterday quick chips, Recent Categories + arrow-key grid navigation, Recent Notes chips, soft duplicate detection warning, **Save & add another**, and post-save **Undo** toast.
- **Android Transaction Entry:** Fixed double top inset, added IME + nav bar padding, raised keypad keys to `48.dp` with `Role.Button`, replaced accidental tap-to-clear with an explicit Clear button, and localized currency prefix/suffix placement.
- **Dashboard & History:** Fixed Web top-category footnote period mismatch and made it clickable on both clients; added Upcoming Scheduled Bills (next 30d) card and collapsed active-filter chips on Web; added per-tab scroll save/restore and global shortcuts (`n`, `/`, `p`, `1`/`2`/`3`); fixed Android Amount sort layout and styled Filter sheet with `FlowRow` chips.
- **Insights & Charts:** Added Savings Rate KPI and clickable category/mover drill-down into Record on both clients; unified Android overview card (removing duplicate stat grid), fixed donut percentages to sum strictly to 100%, anchored `CashFlowChart` baseline at `0`, added `Both` / `Expenses` / `Income` series toggles, and hoisted Canvas `Path` allocations.

## Secondary Flows, PWA & CI/CD
- Wired `PwaUpdateBanner` to `virtual:pwa-register` on Web (deferring reload during queued writes or critical operations), removed `orientation: 'portrait'`, added `"Add transaction"` shortcut (`/?action=add`), and excluded splash PNGs from Workbox precache (43 → 39 entries).
- Fixed Web `.toast-host` z-index above modals (`260`), valid `<label>` markup in `SettingsView`, `<form>` submission in `RecurringEditor`, contrast swatch checkmarks in `CategoriesView`, `<main>` landmark in `PreferencesRecoveryView`, and `aria-pressed` in `AuthView`.
- Fixed Android invisible checked Switch thumb, added visible labels to `MainBottomBar` & `MainNavigationRail` + wide-rail FAB, enabled predictive back, made `SelectionSheetContent` & `OnboardingScreen` scrollable with proper insets, fixed `CategoryBudgetSection` per-field validation, fixed `RecurringManager` singular cadence labels, and added `values-night/themes.xml`.
- Added `--integration` recovery runner acceptance parity to `.github/workflows/release.yml`.
