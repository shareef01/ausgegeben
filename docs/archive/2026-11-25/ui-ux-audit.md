# Ausgegeben UI/UX audit

## 25 November 2026

The overhaul started at `f34e2ad0` with a clean working tree. The baseline web unit suite passed 691 tests and the production web build succeeded. Android built and ran the baseline unit suite using the SDK at `D:/Android/Sdk`. Firebase Auth and Firestore emulators supplied every browser account and financial record. The active project architecture is React, Zustand and repository subscriptions on web, Compose with ViewModels and repositories on Android, and a shared Firebase data model. [Financial parity fixtures](../../../testdata/financial-parity.json) define the currency, aggregation and transfer contracts used here.

### Screen and state inventory

| Surface | Reviewed entry points and states | Priority and result |
| --- | --- | --- |
| Shell and navigation | [MainShell](../../../web/src/views/MainShell.tsx), [MainActivity](../../../app/src/main/java/com/aus/ausgegeben/MainActivity.kt). Record, Insights, Settings, desktop header, bottom navigation and rail, browser history, skip link, verification, cached or pending writes, retry and offline status. | High. Retained labeled navigation and browser history. Settings shows verification, connectivity, queued changes or a sync problem instead of a uniform cloud badge. Pending tab-only writes retain the keep-open message. |
| Record | [RecordView](../../../web/src/views/RecordView.tsx), [RecordScreen](../../../app/src/main/java/com/aus/ausgegeben/ui/RecordScreen.kt), [FinanceSummaryCard](../../../app/src/main/java/com/aus/ausgegeben/ui/components/FinanceSummaryCard.kt). Periods, summary, transfers, global budget, top category, search, type and advanced filters, category filter, grouped rows, overflow menus, undo, show-more, empty/filtered/loading and cache warnings. | High. Web summary and rows used nested cards and large rounded surfaces. Date groups now use opaque sticky headings and separators. Android now shows the currency code and transfer total, with the full width available for long values at large font sizes. Compose rows appear without per-row index scans and staggered animations. |
| Add and edit | [AddTransactionView](../../../web/src/views/AddTransactionView.tsx), [AddTransactionScreen](../../../app/src/main/java/com/aus/ausgegeben/ui/AddTransactionScreen.kt). Type switch, amount and currency, date, category, note, submit, retry, discard, nested category management and offline save. | High. Added web category search, transaction-type-aware management and Enter-to-save from the amount and note fields. Escape restores focus to the right level, including the original launcher after discard. Android adds native category search for long collections and preserves the selected category and draft. The device pass caught a mid-word category heading at 320dp and 200% German text. The heading and its actions now wrap as groups. |
| Categories | [CategoriesView](../../../web/src/views/CategoriesView.tsx), [CategoryScreen](../../../app/src/main/java/com/aus/ausgegeben/ui/CategoryScreen.kt). Type groups, create/edit, icon/color pickers, reorder, delete, merge and linked transaction warnings. | High. Web management opens on the draft's transaction type. Fixed a React state update during Escape dismissal. Existing deletion and migration paths remain the source of truth. |
| Budgets | [BudgetProgressBar](../../../web/src/components/BudgetProgressBar.tsx), [CategoryBudgets](../../../web/src/components/CategoryBudgets.tsx), [InsightsStrip](../../../app/src/main/java/com/aus/ausgegeben/ui/components/InsightsStrip.kt), [CategoryBudgetSection](../../../app/src/main/java/com/aus/ausgegeben/ui/CategoryBudgetSection.kt). Global uncapped/near-limit/reached/over-budget states, category allocation, monthly limits, configurable warning threshold, edit/remove, stale revision and cached progress. | High. Both clients show actual usage above 100% while the track stops at 100%. The global near-limit cue begins at 80%. Unconfirmed remaining amounts are withheld. Category budget removal uses a destructive confirmation. |
| Insights | [InsightsView](../../../web/src/views/InsightsView.tsx), [BillsScreen](../../../app/src/main/java/com/aus/ausgegeben/ui/BillsScreen.kt). Period picker, net cash flow, spending pace, previous period, category ranking, transfers, cash-flow chart/table, movers, averages, budget progress, no data, partial cache and errors. | Medium. Replaced repeated category rings with currency totals and ranked bars. A single category uses a text total and row. A bar encodes the unrounded ratio. Android's cash-flow axis avoids duplicate labels for a single point. |
| Recurring | [RecurringManager](../../../web/src/components/RecurringManager.tsx), [RecurringEditor](../../../web/src/components/RecurringEditor.tsx), [Android recurring screens](../../../app/src/main/java/com/aus/ausgegeben/ui/RecurringManager.kt). Scheduled, paused, ended, blocked, damaged and skipped occurrences, creation, editing and removal. | Medium. Web uses its shared online signal and locale-formatted dates for stuck occurrences. The matching, catch-up and receipt logic stays in the existing repositories. |
| Settings and data | [SettingsView](../../../web/src/views/SettingsView.tsx), [SettingsBackup](../../../web/src/views/SettingsBackup.tsx), [SettingsScreen](../../../app/src/main/java/com/aus/ausgegeben/ui/SettingsScreen.kt). Theme, language, currency, budget, notifications on Android, account, preferences sync, trusted-device storage, export, backup, merge/replace/undo, privacy, sign-out and account deletion. | High for destructive and recovery states. Kept the established sections and localized details. Both platforms surface verification in Account. Backup compatibility and recovery are covered by the existing suites. |
| Authentication and onboarding | [AuthView](../../../web/src/views/AuthView.tsx), [AuthScreen](../../../app/src/main/java/com/aus/ausgegeben/ui/AuthScreen.kt), [OnboardingView](../../../web/src/views/OnboardingView.tsx), [OnboardingScreen](../../../app/src/main/java/com/aus/ausgegeben/ui/OnboardingScreen.kt), [PreferencesRecoveryView](../../../web/src/views/PreferencesRecoveryView.tsx), [AppLoading](../../../web/src/components/AppLoading.tsx). Sign-in/up, password visibility/reset/confirmation, pending/verification/error, optional onboarding steps and preferences recovery. | High for field errors. Web directs focus to actionable validation fields and announces onboarding changes. Android uses a solid surface, standard Material typography and selectable tab semantics. |

### Evidence and follow-up

The [current design guide](../../ui-ux-design-spec.md) records the token and component rules. Web browser evidence lives in `.artifacts/ui-overhaul` and is reproducible with the emulator scripts in the guide. This pass prioritised financial interpretation, input and focus recovery, visible text, and reduction of repeated information. A full assistive-technology audit still requires TalkBack and a desktop/mobile screen reader. Device IME, installed-PWA and predictive-back behaviour require device testing.

| Check | Result |
| --- | --- |
| Web unit and build | 691 tests passed across 62 files. TypeScript, React hook, CSS class and telemetry lint were green. The production build completed. |
| Firebase emulators | 146 Firestore rules tests and 190 repository integration tests passed using isolated local Firestore ports. |
| Browser integration | All 36 tests in `npm run test:e2e` passed against the local Firebase emulators. The final focused rerun passed four tests covering keyboard submission, draft focus, discard and category budgets. |
| Android build and JVM | `assembleProdDebug` and `assembleProdDebugAndroidTest` succeeded. All 494 `testProdDebugUnitTest` tests passed on the isolated rerun, including the Firebase recovery tests. |
| Connected Android | The initial Pixel 7 run passed 45 instrumented tests. The follow-up passed 56 of 56 layout and navigation cases, including all 48 Compose cases at 320dp and 411dp and eight cases with the real gesture and three-button system bars. Both runs used an isolated package. The temporary density and navigation settings were restored after capture. |
| Browser layout | The Chromium matrix covered 320 through 2560px, the three layout boundaries and short landscape. Geometry and focus-order checks passed. At 200% text, the three main tabs and editor were measured on phone and desktop. |
| Component QA | All 66 harness checks passed, including amount layout for EUR, USD, GBP and CHF in English and German, keyboard interactions, cash-flow extremes and live light theme switching. |
| Themes | The contrast probe composites CSS background colors for sampled Record, Insights and Settings labels. All nine explicit palettes passed 4.5:1 after the Light transaction-title token fix. This sampled check covers neither every component nor every WCAG criterion. |
| Visual evidence | 65 paired primary web captures, plus before/after onboarding, empty, offline, queued, confirmation and enlarged-text states. Android produced 29 viewport images and a matrix report for Record, Insights, Add transaction and Settings. Key captures were inspected on phone, tablet and desktop. |
| Performance | The production Insights chunk fell from 8.55 to 7.62 kB gzip. CSS fell from 24.66 to 23.77 kB gzip. Startup and scrolling measurements are below. |

### Performance follow-up

The web comparison used optimized local builds of `f34e2ad0` and the UI overhaul before integration with 2.1.23. Both used the same emulator-only Firebase configuration, gzip, a 1440 × 900 Chromium viewport, and the synthetic 306-transaction account. After a warmup for each build, nine alternating samples used fresh browser contexts. Auth readiness uses form visibility and two animation frames. Record and Insights readiness use the first transaction and populated category breakdown, respectively. Scroll runs traveled the same 2400 CSS pixels in 1.5 seconds. The frame interval is a requestAnimationFrame sample on the host, and main-thread work is the Chrome DevTools Protocol task-duration delta.

| Web median | Baseline | UI overhaul |
| --- | ---: | ---: |
| Navigation to auth form ready | 129 ms | 131 ms |
| Sign-in submit to first Record transaction | 850 ms | 854 ms |
| Insights click to populated breakdown | 432 ms | 410 ms |
| Record scroll p95 animation-frame interval | 33.4 ms | 16.7 ms |
| Record scroll intervals over 25 ms | 24 | 0 |
| Record scroll main-thread task time | 155 ms | 298 ms |

Startup timings were close across the two web builds. The updated Record delivered smoother frame pacing while using more main-thread time during the measured scroll.

A second run used the same builds and scroll distance with scripted scrolling and synthetic mouse-wheel input in headless Chrome. Each result is the median of five alternating runs per build with tracing disabled. The 4× setting simulates a slower CPU on the test host.

| Record scroll | p95 frame interval, baseline → updated | Intervals over 25 ms, baseline → updated | Main-thread task time, baseline → updated |
| --- | ---: | ---: | ---: |
| Scripted, 1× | 33.4 → 16.7 ms | 31 → 0 | 147 → 298 ms |
| Scripted, 4× | 33.4 → 33.3 ms | 30 → 11 | 718 → 1336 ms |
| Mouse wheel, 1× | 33.4 → 16.7 ms | 31 → 0 | 75 → 126 ms |
| Mouse wheel, 4× | 33.4 → 33.4 ms | 32 → 12 | 399 → 611 ms |

Separate Chrome traces showed more time spent painting and preparing compositor layers. In the 4× mouse-wheel trace, Paint increased from 26 to 143 ms and Layerize from 76 to 173 ms. The updated build spent more time painting even though Chrome recorded fewer Paint events in that sample. Under CPU throttling the updated build still had fewer intervals over 25 ms across repeated runs, and the p95 remained around 33 ms.

The Android measurements used the isolated debug build on a Pixel 7 at the original display density with the synthetic account signed in. Nine cold-process launches after one warmup produced a median first draw of 941 ms and a range of 931–966 ms. Across three Record scroll runs of six swipes each, Android reported 35 janky frames out of 816 (4.3%), with per-run p95 frame times of 26–36 ms. The launch sample measures initial display. The Android results describe this build and device.

Raw samples, the Chrome traces, the Android layout report, and the navigation captures are under `.artifacts/ui-overhaul/performance`. Web trace measurements are in `trace-scroll-metrics.json`.

## Historical audit, 23 October 2026

**Date:** 2026-10-23 · **Base commit:** `main` @ `89d2594` · **Branch:** `ui/ux-audit-and-polish`
**Scope of this document:** evidence-based register of confirmed defects in the *current* source, plus
design weaknesses, hypotheses and enhancements kept explicitly apart. Nothing here is a claim about
code I did not open — see "What was inspected" for the exact list.

> Note: the open recovery PR (#89, branch `audit/restore-batch-budget`) touches only data/recovery code.
> This work branches from `main` and does not overlap it.

---

## What was inspected (and what was not)

**Read in full:** `views/MainShell.tsx`, `views/RecordView.tsx` (filter/total wiring), `views/AddTransactionView.tsx`,
`viewmodels/useAddTransactionViewModel.ts`, `components/FinanceSummaryCard.tsx`, `components/PeriodSelector.tsx`,
`utils/analytics.ts#computeTotals`, `theme/tokens.ts` (structure).
**Inventoried by size/structure:** all 7 views, all 17 components, all 11 theme files (`pages.css` 3.6k lines,
`layout.css` 681, `global.css` 435), 3 hooks (`useFocusTrap`, `useBodyScrollLock`, `useHaptics`).
**Greps (evidence only):** navigation/history APIs, unsaved-change handling, discard strings (en/de), keyboard
handlers, `computeTotals` call sites.

**Not yet inspected** (so not reported on): `AuthView`, `OnboardingView`, `SettingsView` (1.1k lines),
`CategoriesView`, `InsightsView` and its charts beyond `computeTotals`, the Android UI beyond
`AddTransactionScreen`'s discard dialog, and all CSS internals beyond class-name usage.

Known strengths worth preserving (verified, not assumed): skip link + `aria-current` on both navs, inactive tab
panels are `inert` **and** `aria-hidden` (so background content is neither focusable nor announced), the
transaction editor already traps focus, locks body scroll, exposes `role=dialog`/`aria-modal`/`aria-labelledby`,
marks `aria-invalid`/`aria-describedby` on the amount and category fields, uses `aria-pressed` on the category
chips, and the analytics period picker is a proper focus-trapped dialog. Category chips are buttons, segmented
control is a real control, and every icon-only control carries an `aria-label` + `title`.

---

## Confirmed defects (reproducible from source)

| # | Issue | Severity | Evidence | User impact | Fix | Complexity | Regression risk | Verification |
|---|---|---|---|---|---|---|---|---|
| **UX-1** | **Editing an existing transaction discards edits with no confirmation.** `requestClose()` only prompts when `!vm.isEditing`; Escape, backdrop click and the ✕ all close an edited form immediately. | **Critical** (silent data loss) | `views/AddTransactionView.tsx:43-63` (`if (!vm.isEditing && hasUnsavedChanges)`), comment on :43-44 states the create-only intent | User edits amount/note/category, hits Escape or the backdrop by habit, loses the edit with no warning and no undo | Baseline the loaded row and prompt on *any* real change (create **and** edit); no prompt when nothing changed | S | Low — touches only the close path, not persistence | Pure `isFormDirty` unit tests for create + edit + no-op reformat; editor still saves unchanged |
| **UX-2** | **"balance" label for a period net.** The headline number is `income − expenses` for the selected period (`computeTotals().net`; transfers excluded from `net`), labelled `summaryBalance: 'balance'`. | **High** (financial misinterpretation) | `components/FinanceSummaryCard.tsx:15,21`; `i18n/en.ts:120`; `utils/analytics.ts:35-51` | A reader can take it as their *account* balance, and a month with transfers shows a net that excludes them | Rename to "net this period" / "net cash flow" (en + de), keep the formula, surface transfers when non-zero so the number is explainable | S | Low — copy + one conditional row | Unit test that the label key changed and `computeTotals` is untouched; screenshot check |
| **UX-3** | **Day-group totals ignored the active filter.** Rows were search/type/category filtered but each date group's total came from the unfiltered period. | **High** (visible numbers disagreed with visible rows) | `viewmodels/useRecordViewModel.ts` (two independent memos) + `views/RecordView.tsx:73-83` | Filtering to one category left day headers adding up the whole day | **Fixed in Round 2:** `buildRecordList` derives rows *and* totals from one input; `groupRecordRows` owns the grouping; a note explains the difference while a filter is active | M | Low — display-only | `recordDayTotals.test.ts` (19 tests: search/type/category/min/max/combined, both sort axes, same-day, midnight, orphan category, empty) |
| **UX-4** | **No history integration: browser Back left the app.** Navigation was `useState<Tab>`; there was no `popstate`/`pushState`/URL sync anywhere in `web/src`. | **High** (web/PWA navigation contract) | `views/MainShell.tsx` + repo-wide grep returning **zero** matches | In an installed PWA, Back exited the app instead of returning to the previous tab; no tab was linkable | **Fixed in Round 2:** tab lives in `?tab=` (not the fragment — `#app-main` is the skip-link target); `pushState` on change, `popstate` re-reads the URL, mount normalises with `replaceState`, focus moves to `#app-main` on Back/Forward only, visited panels stay mounted and `inert` | M | Low (verified: no remount, state preserved) | `tabHistory.test.ts` (15) + `e2e/tabHistory.spec.ts` in Chromium: history entries, Back/Forward, duplicate suppression, URL on load, invalid fallback, reload, unrelated params, skip link |
| **UX-5** | **The period listbox had no keyboard model and no accessible name.** | **High** (WCAG 2.1.1, 4.1.2) | `components/PeriodSelector.tsx` (no `onKeyDown`, focus never entered the list, unnamed listbox) | Keyboard/AT users got a popup that behaved like nothing they expect | **Fixed in Round 2:** WAI-ARIA listbox with roving tabindex, focus-on-open, Arrow/Home/End, native Enter/Space activation, Escape and Tab both restore focus to the trigger, `aria-labelledby` names trigger and listbox; index maths extracted to `utils/listbox.ts` | M | Low | `listbox.test.ts` (12) + `e2e/periodSelector.spec.ts` in Chromium: name, focus-on-open, arrow/wrap, Home/End, Enter, Escape + focus restore, selection state, pointer path, single tabbable option |

## Design weaknesses (judgement, with evidence — not bugs)

| # | Observation | Evidence | Recommendation |
|---|---|---|---|
| DW-1 | Mobile nav was **icon-only**; labels existed only in `aria-label`/`title`, so sighted users had to infer meaning from glyphs (the dock has no hover state to reveal a tooltip). | `MainShell.tsx` (mobile dock) | **Fixed in Round 5:** visible labels under each icon, and the label *is* the accessible name, so the visual and screen-reader names cannot diverge. The desktop rail keeps `aria-label` + `title`; visible labels there belong with the wider visual pass because the sliding indicator is sized from icon-width items. |
| DW-2 | The summary card's *value* has no unit context beyond the currency symbol, and the eyebrow sets "balance · period" in a small–caps style. | `FinanceSummaryCard.tsx:20-27`; `.finance-summary-card__eyebrow` in `pages.css` | Pair the number with its period in normal case, and let the label carry the semantics (depends on UX-2). |
| DW-3 | Two different period-selection idioms coexist: an inline listbox popup (Record) and a bottom-sheet dialog (Insights). | `PeriodSelector.tsx` (both components) | Pick one interaction for period selection; the sheet is the better mobile pattern. |
| DW-4 | `pages.css` is 3 638 lines for a 7-view app; visual rules for one component can live three files away (`polish.css`, `premium.css`, `ios.css`, `layout.css`). | file sizes in `web/src/theme` | Not a defect a user sees, but it makes every visual change risky. Consolidate per-component rules as components are touched (opportunistic, not a rewrite). |

## Hypotheses (need user testing or measurement — not asserted as defects)

* **H-1** The transaction editor's field order (type → amount → date → category → note) puts the category rail — a long horizontal scroll — above the note, which may bury the primary action on small screens. Measure with a scroll-depth/tap-count probe at 320 px.
* ~~**H-2** The editor's "Save" label is lower-cased and may read as disabled/secondary.~~ **Withdrawn in Round 12 — the capture disproves it.** The save control is a full-width solid-green primary button spanning the editor footer; nothing about it reads as secondary. The lowercase label is the product's voice, not a hierarchy signal.
* **H-3** Swipe-to-delete discoverability on the transaction list is unknown; the gesture has no visible affordance until used.
* ~~**H-4** Insights charts expose a picture description with no numbers.~~ **Withdrawn in Round 9 — the hypothesis was wrong.** `CashFlowChart` announces its label *and* both totals (`role="img"` + `aria-label` containing income and expense, `CashFlowChart.tsx:162,208-209`), and `DonutChart` announces the total plus **every category with its percentage** (`DonutChart.tsx:103-113`). Verified by reading the label construction, not by assuming. No change was needed here, and none was invented.

## Optional enhancements (explicitly not required by the current brief)

* Category drill-down from Insights into a filtered Record view.
* "Budget pace" projection on the record header.
* Keyboard shortcut for "new transaction" on desktop.

---

## Prioritised backlog (this branch)

**P0 — UX-1 and UX-2 shipped in this round; UX-5 next**
1. ✅ **UX-1** unsaved-edit protection — *done, then superseded*: this branch first added its own `isFormDirty`/`toTransactionBaseline`, but `main` shipped an equivalent guard in #91 (`viewmodels/transactionDirty.ts`, `vm.isDirty`). When `main` was merged in, this branch's copy was dropped in favour of #91's, and the cases #91's tests lacked (edit-then-undo, leading zero, thousands separators, unparsable amount, whitespace-only note) were moved into `transactionDirty.test.ts`.
2. ✅ **UX-2** financial terminology — *done* on **both** platforms: `summaryBalance` → "net cash flow" (en) / "überschuss" (de) in `i18n/en.ts` + `i18n/de.ts`, and `summary_balance_period` → "Net cash flow · %1$s" / "überschuss · %1$s" in the Android resources. Formula untouched. Surfacing a transfers row (Android already defines a `summary_transfers` plural; web shows transfers only on Insights) is deferred to the visual pass so it lands on both platforms at once.
3. ✅ **UX-5** period listbox keyboard + accessible name — *done*: full WAI-ARIA listbox pattern in `components/PeriodSelector.tsx` (roving tabindex, focus-on-open, Arrow/Home/End, native Enter/Space, Escape/Tab restore focus, `aria-labelledby` for trigger and listbox), index maths in `utils/listbox.ts`. A native `<select>` was considered and rejected: the popup carries the selected-state check icon and the month list, and swapping it would be a visual regression ahead of the Round-3 redesign. **Verified in Chromium** (`e2e/periodSelector.spec.ts`), not just by unit tests.

**P1 — completed in Round 2**
4. ✅ **UX-3** day totals now follow the displayed rows. `buildRecordList` (view model) derives rows **and** totals from one input; `utils/recordGrouping.ts` owns grouping (including "amount sorting shows no day total"); `RecordView` shows a note while a filter is active so the filter-independent period summary and the filtered list totals can never look like they disagree. Covered by 19 pipeline tests.
5. ✅ **UX-4** tab history via `?tab=` (chosen over the fragment because `#app-main` is the skip-link target): `pushState` on a genuine change, `popstate` re-reads the URL, a mount-time `replaceState` normalises the URL, focus moves to `#app-main` only for history navigation, unrelated query parameters and fragments are preserved, and visited panels stay mounted/`inert`. Covered by 15 unit tests **and** `e2e/tabHistory.spec.ts` in Chromium.

**P2 — visual implementation (after P0/P1 land)**
6. Token pass: extend `tokens.ts` (surface hierarchy, semantic income/expense/transfer already exist) and audit contrast across the 8 palettes.
7. Shell: visible mobile nav labels (DW-1), desktop rail refinement.
8. Dashboard: summary card + budget progress + transaction rows.
9. Editor: field order/ergonomics (H-1), save-button affordance (H-2), swipe affordance (H-3).
10. Insights: chart text alternatives (H-4), one period idiom (DW-3).

**P3 — Android parity**
11. Mirror UX-1 and UX-2 in `AddTransactionScreen`/`AddExpenseViewModel` and strings; confirm Compose semantics; no CSS-like patterns.

---

## Method notes

* Every "confirmed" row above cites a file and the line where the behaviour is decided; a reviewer can
  check each one without running the app.
* Nothing in this document claims a manual screen-reader (VoiceOver/TalkBack) session, a browser matrix run,
  or a visual diff — those are Phase 6 items and will be reported with real output or as blocked.
* Financial formulas are treated as fixed contracts: `computeTotals`, `sumMonthExpenses` and the
  currency handling are not changed by this work; only their *labels* and *presentation*.

---

# Round 2 additions

## German financial copy (Task 4)

Round 1 changed the German headline from `saldo` to `überschuss`. On review that is still wrong for
half the cases: *Überschuss* means surplus, so a zero or negative net renders as "Überschuss −120 €",
which reads as a contradiction. The label is now neutral and period-scoped on both clients:

| | before (R1) | after (R2) |
|---|---|---|
| web `en` | `net cash flow` | `net cash flow` (unchanged — already neutral) |
| web `de` | `überschuss` | **`netto im zeitraum`** |
| Android `en` | `Net cash flow · %1$s` | unchanged |
| Android `de` | `überschuss · %1$s` | **`netto im zeitraum · %1$s`** |

The formula is untouched (`computeTotals().net` = period income − period expenses, transfers
excluded on both platforms). Web renders `netto im zeitraum · Mai 2026`; Android upper-cases the
same string via `uppercase()` in `FinanceSummaryCard.kt`, which is a typography decision for Round 3.

## Expanded audit coverage (Task 5)

Previously unreviewed views are now inspected to the depth stated. I read the whole of `AuthView`
and `OnboardingView`, and — because `SettingsView` is 1 101 lines and `CategoriesView` 463 — I read
their structure and interaction-relevant regions (dialog/confirm scaffolding, section headings,
live regions, per-row action labels) rather than every line. No claim is made about their CSS.

| View | Verdict | Evidence |
|---|---|---|
| `AuthView.tsx` | **Sound.** Labelled inputs, `autoComplete` for email/current/new password, submit prevented, config error and auth error both `role="alert"`, info/sync `role="status" aria-live="polite"`, password-visibility toggle labelled, sign-in/up switch labelled. | `:110`, `:124-160`, `:181`, `:213-215` |
| `OnboardingView.tsx` | **Sound.** Step dots are buttons with `aria-current="step"` inside a labelled `group`, slide has `h2` + body, skip always available, Back hidden on the first slide. | `:45-66` |
| `SettingsView.tsx` | **Sound but large.** Section titles are real `h2`s; every destructive action (sign out, delete account, export-truncated, restore, replace) is behind a `ConfirmDialog`; sync errors, deletion-pending and unresolved-replace states are `role="alert"`. Risk is structural (one 1 101-line file, modal scaffolding repeated), not interactional. | `:440`, `:453`, `:469`, `:528-539`, `:755`, `:1017`, `:1141` |
| `CategoriesView.tsx` | **Sound.** `role="dialog" aria-modal aria-labelledby` with a focus trap that pauses for nested confirms, icon/colour groups labelled, per-row buttons named with the category (`Edit: Groceries`, `Move up: Groceries`). | `:65`, `:220-222`, `:271`, `:291`, `:364-375` |

**New confirmed defect (Low)**

| # | Issue | Severity | Evidence | Impact | Fix |
|---|---|---|---|---|---|
| UX-6 | Sign-in failure does not mark the offending field invalid: only the confirm-password field sets `aria-invalid`, so an email/password failure is announced once via `role="alert"` but the field itself carries no invalid state for AT navigation. | Low | `AuthView.tsx:181` is the only `aria-invalid`; `:213` is the alert | A screen-reader user who returns to the field later gets no indication it was rejected | Set `aria-invalid` on email/password when the corresponding error is active; keep the single alert |

**Design weaknesses confirmed (not fixed this round)**

* `DW-5` — `SettingsView.tsx` mixes nine concerns in one file with repeated modal scaffolding; splitting
  is a Round-3 (or later) refactor, not a UX defect a user sees.
* `DW-6` — Onboarding has no explicit "you can change this later" reassurance on the notification
  step; worth a copy test rather than an unverified change.

## Android parity obligations from Round 2

| Item | Obligation |
|---|---|
| UX-3 day totals | ✅ **Done in Round 4.** `ExpenseViewModel.uiState` now computes `dayTotalsByDay` from the same `filterRecords` call (same inputs) that feeds `pagedExpenses`, and `RecordScreen` shows the `record_totals_filtered` note while a filter is active. Regression test: `ExpenseViewModelTest.dayTotals_followTheFilteredRows`. |
| UX-5 period selector | Android already uses a modal sheet with real buttons; verify TalkBack announces the selected period and that the sheet traps/restores focus. No code change expected. |
| UX-1 dirty check | ✅ **Done, via #91.** Round 3 added `util/TransactionDraft.kt`; `main` then shipped the same guard in #91 (`ui/TransactionDraftDirty.kt`, `ui/DiscardGuard.kt`, `AddExpenseViewModel.hasUnsavedChanges()`), including the ✕ fix below, and this branch's copy was dropped when `main` was merged in. See Round 3. |
| UX-4 | Not applicable — Android has no URL. |
| Copy | Done: `netto im zeitraum` in `values-de`. |
---

# Round 3 additions — Android parity (UX-1)

## Two defects, not one

Parity work on the Android editor uncovered a second, wider instance of the same defect:

| # | Issue | Severity | Evidence | Fix |
|---|---|---|---|---|
| UX-7 | The top-bar **✕** called `onBack()` directly, so it discarded a half-typed **new** transaction with no confirmation — the `BackHandler` guard only ever covered the system Back gesture. | High | `AddTransactionScreen.kt` `ObsidianTopBar(onBack = onBack)` → `AppIconButton(onClick = onBack)` | Both paths now call one `requestClose` lambda |

## What changed

> **Superseded.** This round added `util/TransactionDraft.kt` (+ `TransactionDraftTest`) and a `baseline` flow in `AddExpenseViewModel`. `main` merged an equivalent guard first (#91): `ui/TransactionDraftDirty.kt`, `ui/DiscardGuard.kt`, `AddExpenseViewModel.hasUnsavedChanges()`/`isDraftLoading`, and a `requestClose` in `AddTransactionScreen` that both Back and the ✕ go through. When `main` was merged into this branch, #91's version was kept and this round's implementation removed. Cases from `TransactionDraftTest` that #91's tests lacked (edit-then-undo, leading zero, thousands separators, placeholder `"0"` vs empty vs unparsable, whitespace-only note) now live in `TransactionDraftDirtyTest`.

Android suite: **42 suites / 348 tests, 0 failures** (9 emulator-only skips) plus `lintProdDebug`. No web or Firestore behaviour touched.
---

# Round 4 additions — Android UX-3 parity

**Defect (same class as the web UX-3):** `ExpenseViewModel` computed `dayTotalsByDay` from
`listExpensesShared` — the *unfiltered* period — while the rendered rows came from `pagedExpenses`
(search/type/category/amount filtered). Every day header therefore contradicted the rows under it
whenever a filter was active.

**Fix:** the totals are now derived inside the `uiState` combine from the same `filterRecords(...)`
call, with the same inputs, that `pagedExpenses` uses; `RecordScreen` shows
`record_totals_filtered` ("day totals reflect the active filters" / "tagesummen folgen den aktiven
filtern") while a filter is active. The period summary card stays filter-independent on both
platforms.

**One approach rejected, and why:** the first implementation made `pagedExpenses` a shared flow
(`shareIn`) and derived the totals from it, so there would be literally one filter pass. It broke six
existing view-model tests: sharing couples a public flow to the view-model lifecycle, and
`WhileSubscribed` restart behaviour under virtual time is not what those tests assert. Reverted in
favour of "one predicate, two call sites", which keeps the guarantee that matters (the rows and the
totals cannot disagree about *which* rows are visible) without changing any flow's lifecycle.

**Tests:** `ExpenseViewModelTest.dayTotals_followTheFilteredRows` — 16.0 unfiltered → 12.5 with a
search → 16.0 after clearing, all read from `uiState.dayTotalsByDay`. Android suite: 42 suites /
349 tests, 0 failures (9 emulator-only skips) + `lintProdDebug`.

---

# Round 5 additions — shell clarity, auth field state, one regression the old suite caught

## Fixed

| # | Change | Evidence |
|---|---|---|
| DW-1 | Mobile dock items now show a visible label under the icon (11 px, truncating at 4.25 rem so `einstellungen` cannot widen the dock). The label **is** the accessible name, so the visual and screen-reader names are the same string. Icons keep their 22 px size and every item keeps a >= 44 px target. | `MainShell.tsx`; `.bottom-nav-pill__item` / `__label` in `polish.css` |
| UX-6 | Sign-in now marks the field the rejection concerns with `aria-invalid`: email for "enter your email" / "already registered", password for weak or mismatched, and **both** for "invalid email or password" (either could be wrong, so guessing would be worse). Previously only the confirm-password field carried the state. | `AuthView.tsx` |

The desktop rail keeps `aria-label` + `title` for now: its sliding indicator is sized from
icon-width items, so visible labels there belong with the wider visual pass, not a one-off.

## A regression the pre-existing suite caught (fixed in this round)

Round 2 moved the active tab into `?tab=`. That made a **signed-out session leave its tab named in
the URL**, so signing out on Settings and signing in as someone else landed the next person on
Settings. `e2e/recordFilters.spec.ts`, written long before this work, failed on exactly that;
`e2e/categoryBudgets.spec.ts` failed for the same reason.

Fix: `authService.signOut()` resets `?tab=` to `record` before the shell unmounts, and the shell
also resets to Record when a *new* identity appears (tracked with a ref, so an initial `?tab=` deep
link still survives auth resolution).

Stated plainly: the Round-2 change was only verified against the specs written for it. Running the
**whole** suite is what caught this, which is why this round validates all of it.

## New verification: measured layout rather than asserted layout

`e2e/layout.spec.ts` (2 Chromium tests) measures at 320 / 375 / 390 / 430 px and 768 / 1024 / 1440 px:

* document `scrollWidth <= clientWidth + 1` at every width — no horizontal scrollbar;
* every dock item shows a label, is >= 44 x 44 px, and sits fully inside the viewport;
* the dock is **absent from the DOM** at desktop widths, where the header rail is present instead.

## Test evidence (all executed)

```
web unit            41 files / 422 tests passed
tsc --noEmit        clean
lint:css            528 class tokens, no undefined utilities
vite build          ok
Playwright/Chromium 16/16 passed — authLifecycle, categoryBudgets, recordFilters,
                    recurring, tabHistory, periodSelector, layout (the whole suite)
```

---

# Round 6 additions — summary explainability, day labels, and a dock bug the screenshot found

## Changed

| # | Change | Evidence |
|---|---|---|
| UX-2 (follow-up) | The summary now shows **transferred** (amount + count, via `computeTotals().transferCount`) whenever the period contains transfers, so `net cash flow` (income − expenses) is explainable instead of looking like it dropped rows. | `FinanceSummaryCard.tsx`, `analytics.ts`, `.finance-stat-chip--transfer` in `premium.css`; analytics unit test |
| DW-2 (partial) | Day-group labels were an 11px all-caps micro-label; now 13px sentence case at weight 600 (desktop 14px), in both `layout.css` and `polish.css`, with the inline Tailwind utilities removed so one source governs. | `RecordView.tsx`, `layout.css`, `polish.css` |
| DW-1 (fix) | Once the dock items gained labels, the nav pill widened **over the FAB** at 390px. The pill can now shrink (`flex: 0 1 auto; min-width: 0`), items shrink to their 44px minimum, and the FAB is `flex: 0 0 auto`. | `polish.css` |

## How that dock bug was found — and why the test now catches it

The captured 390px screenshot showed "settings" half-hidden behind the + button, while
`e2e/layout.spec.ts` was green. The assertion measured **document** overflow, which an overlapping
*flex sibling* does not cause. `layout.spec.ts` now also asserts
`pill.right <= fab.left + 1` at every mobile width, so the class of bug cannot come back silently.

Screenshots were captured (Playwright, emulator-backed, seeded inline) to a **temporary directory
outside the repo**: record at 1280x880 and 390x844 in light and dark, insights desktop light, and
the editor desktop light. They are working evidence for this round, not committed assets — the
published README images were not touched, and there is still no *before* set for these rounds (that
needs a second worktree plus a second seeded emulator run).

## Still visible in the captures (next slice)

* The summary eyebrow ("NET CASH FLOW · THIS MONTH") is still an 11px all-caps micro-label, and
  "MOST SPENT ON GROCERIES" is a full-width uppercase bar that reads like an alert rather than
  information. Both are the DW-2 antipattern the spec names; they need the typography pass, not a
  one-line change.
* The card's hero number is 36px+ with a gradient/shadow treatment; the spec's target is 28-36px
  with tabular figures and no glow on data.
* Android equivalents (`summary_balance_period` is `uppercase()`-ed in Compose, `labelStyle()`
  everywhere) — same pass, second platform.

## Test evidence

```
web unit            41 files / 423 tests passed   (+1: transfers counted for the summary)
tsc --noEmit        clean
lint:css            527 class tokens, no undefined utilities
vite build          ok
Playwright/Chromium 16/16 full suite + layout spec re-run after the dock fix (3 targeted, green)
```
---

# Round 7 additions — typography pass on the summary and the day list

## Changed (web)

| Element | Before | After |
|---|---|---|
| Summary eyebrow | 10px, weight 800, **all caps**, 0.12em tracking | 13px, weight 600, sentence case |
| Hero metric | `clamp(2.5rem, 8vw, 4rem)` (up to 64px), weight 900, glow/gradient | `clamp(1.875rem, 5vw, 2.25rem)` (30-36px), weight 700, no text-shadow; tabular figures come from the global rule |
| Stat chip labels | 11px, weight 800, all caps, 0.1em | 12px, weight 600, sentence case |
| "most spent on X" | 12px all caps on a red-tinted bar (read as an alert) | 14px sentence case on a neutral surface with a hairline border |
| Day-group labels | 11px all caps, 0.14em | 13px sentence case, weight 600 (14px desktop); inline utilities removed so CSS governs |

Verified by re-capturing the emulator-backed screenshots (390x844 and 1280x880, light and dark): the
record screen now reads as data rather than as chrome, and the day headers and group totals are
legible at a glance.

## Not done in this slice (queued, with the reason)

* **Android typography parity**: `summary_balance_period` is `.uppercase()`-ed in Compose, the hero
  is 52.sp, and `labelStyle()` (a shared all-caps style used across many screens) drives the small
  labels. Changing `labelStyle()` is an app-wide visual change, so it belongs in a slice of its own
  rather than being smuggled in with a single-card fix.
* **"FILTERS" sidebar heading** is still an all-caps label; it is part of the same family and will go
  with the shared style change.
* The dock still floats over content while scrolling. Checked, not a bug: `.app-shell__main` already
  reserves 10rem of bottom padding on mobile; content passing under a floating dock mid-scroll is the
  intended pattern here.

## Test evidence

```
web unit            41 files / 423 tests passed
tsc --noEmit        clean
lint:css            527 class tokens, no undefined utilities
vite build          ok
Playwright/Chromium 16/16 passed (full suite)
```
---

# Round 8 additions — Android typography parity (shared style + hero)

## Changed (Android)

| Element | Before | After |
|---|---|---|
| `SectionLabelStyle` (shared, 7 files) | 11sp Bold, 1.5sp tracking | 12sp SemiBold, 0.2sp tracking |
| Summary eyebrow | `summary_balance_period`.uppercase() | sentence case |
| Summary hero | 52sp Bold, gradient brush + 24px coloured shadow | 36sp SemiBold, solid tone colour, tabular, no glow |
| "most spent on X" | `.uppercase()` | sentence case |
| Dead code | `AuroraTokens.balanceBrush` + now-unused `Brush`/`Shadow`/`Offset` imports | removed |

The shared style is the small lever that reaches every screen: it keeps the size in the 12sp
territory and drops the wide tracking, which *reduces* text width, so nothing that fitted before
can start wrapping. Only the two labels whose case differed from the web build had `.uppercase()`
removed here.

## Deliberately not done: the other 12 uppercase call sites

**30 `.uppercase()` call sites remain across 9 UI files** (corrected count; the commit message
said 14 and undercounted): `BillsScreen` 9, `AddTransactionScreen` 5, `AuthScreen` 3,
`FinanceSummaryCard` 3 (labels other than the summary eyebrow), `IosSurfaces` 3,
`CategoryBudgetSection` 2, `OnboardingScreen` 2, `RecordScreen` 1, `components/Charts` 1.
That is the Insights/editor/auth visual pass, and it needs a screen-by-screen check on a device —
with no AVD in this environment I would be changing layouts I cannot look at. Recorded as the next
Android slice.

## Verification limitation, stated plainly

This Android slice is verified by **compilation, lint and the unit suite** (42 suites / 349 tests,
0 failures) — *not* visually. No Android screenshot exists for it: capturing one needs an AVD and the
seed script, which is the same gap the web rounds closed with Playwright. The Compose changes are
mechanical (one shared TextStyle, one Text, one removed helper) precisely because they cannot be
inspected here.
---

# Round 9 additions — Insights labels, and a hypothesis withdrawn

## H-4 withdrawn (evidence beats hypothesis)

I had recorded "charts have accessible names but the data is not exposed as text". Reading the label
construction shows that is false on both charts:

* `CashFlowChart.tsx:162` builds `ariaSummary` from the *totals* — `"cash flow chart. income: X. expense: Y."`
  — and puts it on `role="img"` (lines 208-209).
* `DonutChart.tsx:103-106` builds a summary of **every segment** with its rounded percentage, and
  lines 111-113 prepend the chart name and the centre total.

So Insights already gives screen-reader users the numbers, and there was nothing to fix. Recorded as
withdrawn rather than replaced with unrelated "improvements" to fill the slot.

## Changed: the remaining black-caps label family on Insights

The captured Insights screenshot showed the screen's dominant texture was all-caps tracked
micro-labels. Three classes carried it; all now match the sentence-case treatment used elsewhere
(12px, weight 600, 0.01em tracking):

| Class | Was | Now |
|---|---|---|
| `.insights-period-card__label` | 11px, w800, uppercase, 0.12em | 12px, w600, sentence case |
| `.insights-summary-dock__label` | 11px, w800, uppercase, 0.12em | 12px, w600, sentence case |
| `.insights-cashflow-card__label` | 10px, w800, uppercase, 0.12em | 12px, w600, sentence case |

`.insights-metric-card__stat-label` was already correct (12px, w600) and was left alone.

## What the Insights capture shows is still needed (next slice)

The hierarchy, not the type, is now the main weakness — and it is a product-shape change, so it is
stated rather than silently reordered:

1. **"Category budgets" occupies the largest card and sits first**, showing only "No category
   budgets configured", while the spending/income distributions are below the fold. The brief's
   intended narrative is overview -> change -> drivers -> distribution -> trend -> budget.
2. Nine cards of near-equal weight: no visual hierarchy between the period summary, the metrics,
   the shifts and the charts.
3. Section titles ("SPENDING PACE", "VS PREVIOUS MONTH", "TOP SHIFTS VS LAST MONTH", "EXPENSE",
   "INCOME") are still rendered by `AccentTitle`/card titles in caps; they need the same treatment,
   which means touching a shared title component across screens.

## Test evidence

```
web unit            41 files / 423 tests passed
tsc --noEmit        clean
lint:css            527 class tokens, no undefined utilities
vite build          ok
```
---

# Round 10 additions — Insights narrative order

The captured screenshot after Round 9 still showed the structural problem: **"Category budgets" held
the most valuable position on the screen**, showing only "No category budgets configured", while the
spending and income distributions sat below the fold.

## Reordered (web)

The card order now follows the narrative the brief specifies:

| Position | Before | After |
|---|---|---|
| 1 | Category budgets | Spending pace + vs previous month (overview + change) |
| 2 | Spending pace / comparison | Top shifts (biggest drivers) |
| 3 | All-time averages | Category distributions (expense / income / transfer) |
| 4 | Top shifts | Cash-flow trend |
| 5 | Category distributions | Category budgets (budget performance) |
| 6 | Cash-flow trend | All-time averages ("additional detail") |

Verified by re-capturing the Insights screen at 1280x880: the metrics, the top-shift row and both
donuts are now inside the first viewport.

## Still uppercase in that capture (next slice)

`SPENDING PACE`, `VS PREVIOUS MONTH`, `TOP SHIFTS VS LAST MONTH`, `EXPENSE`, `INCOME` and the chart
legend come from shared title components (`AccentTitle` and the metric-card titles), not from the
label classes fixed in Round 9. Changing them touches a component used by several screens, which is
why it is a slice of its own rather than another one-line change.

## Test evidence

```
web unit            41 files / 423 tests passed
tsc --noEmit        clean
vite build          ok
screenshot          1280x880 Insights after the reorder, captured and inspected
```
---

# Round 11 additions — Insights card titles, and an honest inventory of what is left

## Changed

| Class | Role | Before | After |
|---|---|---|---|
| `.insights-category-card__title` | real `h2` via `AccentTitle` | 11px, w800, uppercase, 0.12em | 16px, w600, sentence case |
| `.insights-metric-card__title` | card heading | 11px, w800, uppercase, 0.12em | 15px, w600, sentence case |

One deliberate deviation from the design spec, recorded rather than hidden: the spec gives section
headings 18-20px, but these are **card-level** headings whose job is to let the distribution number
dominate. 16px/15px keeps the numbers the largest thing in the card, which is the screen's purpose.

## Remaining all-caps inventory (this is the honest list)

**19 CSS rules still set `text-transform: uppercase`**, plus **30 `.uppercase()` call sites in Kotlin**
across 9 Android files. They are not all wrong: some label secondary chrome where caps are a
deliberate device. Flipping them in bulk without looking at each screen is exactly the kind of blind
change this work has avoided, so they are enumerated rather than guessed at:

* Web: `layout.css` 1 rule; `pages.css` 18 rules (settings rows, badges, chips, sheet headers,
  footer labels). The Insights titles fixed here were the two that were semantically headings.
* Android: `BillsScreen` 9, `AddTransactionScreen` 5, `AuthScreen` 3, `FinanceSummaryCard` 2,
  `IosSurfaces` 2, `CategoryBudgetSection` 2, `OnboardingScreen` 2, `Charts` 1 (26 UI call sites; `Type.kt` and `BackupFormat.kt` also match the grep but are a comment and a non-UI format).
  Since this list was written, three were removed after checking them on a Pixel 7: the summary
  card's Earned/Spent labels, the Record day header, and `GroupedSectionLabel` (Settings, category
  and period-picker section headings), each matching its web counterpart.

## Test evidence

```
web unit            41 files / 423 tests passed
lint:css            527 class tokens, no undefined utilities
vite build          ok
```
---

# Round 12 additions — form labels, and a second hypothesis withdrawn

## Changed

`.field__label`: 10px, weight **900**, uppercase, 0.1em tracking → 13px, weight 600, sentence case.
One rule, because the class is shared by every form in the app (transaction editor, auth, settings) —
the editor capture showed `AMOUNT` / `DATE` / `CATEGORY` / `NOTE / VENDOR` as the last all-caps family
in that flow. Sentence case is also narrower, so no label can begin wrapping where it did not before.

## H-2 withdrawn

I had hypothesised that the lowercase "save" label might read as disabled or secondary. The captured
editor shows a **full-width solid-green primary button** pinned to the footer — the most prominent
element in the dialog. The hypothesis was wrong, and the lowercase is the product's voice rather than
a hierarchy signal. Nothing was changed for it.

## What the editor capture also shows (not changed, with reasons)

* The category rail clips its last chip at the modal edge. That is a horizontally scrolling rail by
  design (the view scrolls the selected chip into view), not an overflow bug — but it has **no
  affordance** that more chips exist. A fade or peek is a real improvement and is queued rather
  than guessed at.
* `field__input` heights, the segmented type control and the amount field all measured ≥ 44px in the
  capture, which is why no touch-target work was needed here.

## Test evidence

```
web unit            41 files / 423 tests passed
lint:css            527 class tokens, no undefined utilities
vite build          ok
Playwright/Chromium 5/5 (layout + tab history, re-run after the CSS change)
```
---

# Round 13 additions — Settings section headings, and a capture-tooling trap

## Changed

`.settings-section__title` (a real `h2`, rendered by `SettingsView`'s `Section`): 11px, weight 800,
uppercase, 0.12em tracking → **13px, weight 600, sentence case**. "preferences", "data", "about" are
headings a user scans; they were styled as eyebrows.

## A false positive I caught in my own tooling (worth recording)

The first Settings capture came back **washed out** — content at roughly 15% opacity while the nav and
FAB stayed crisp. It looked like a severe rendering bug. It was not:

* the diagnostic showed the active tab panel at `opacity: 1`, no overlay/backdrop/sheet layers present,
  and the page settled after 2s;
* the crisp elements were exactly the ones using `backdrop-filter`;
* the washed captures were the ones taken with Playwright's `fullPage: true`.

**Chromium composites `backdrop-filter` layers incorrectly in full-page screenshots.** Re-capturing
viewport-only produced a crisp, correct image. Rule for future rounds: capture the viewport, or scroll
and capture sections — never `fullPage` on this UI. Nothing was "fixed" in the app for a bug that
existed only in the screenshot.

## Observed on the settled Settings capture (queued, not changed)

* "CLOUD SYNC ENABLED" is still an all-caps badge; the remaining caps live in badges/chips rather than
  headings, which is the legitimate use the spec allows for status markers.
* The left column ("data") is much taller than the right ("category budgets", "about"), leaving a large
  empty area on desktop. A balanced two-column split is layout work for the wider Settings pass.
* "recurring transactions" renders as a wide outlined button with a bold label, unlike the icon+title+
  subtitle+chevron rows around it — an inconsistent row treatment worth normalising.

## Test evidence

```
web unit            41 files / 423 tests passed
lint:css            527 class tokens, no undefined utilities
vite build          ok
screenshot          1280x1400 Settings viewport capture, crisp, inspected
```
---

# Round 14 — the brief's full validation command, executed

`./gradlew testProdDebugUnitTest lintProdDebug assembleProdDebug` (the exact command the assignment
specifies) now runs end to end:

```
BUILD SUCCESSFUL in 35s
app/build/outputs/apk/prod/debug/app-prod-debug.apk   81,609,376 bytes
unit tests: 349, failures: 0
lint:       green (report at app/build/reports/lint-results-prodDebug.html)
```

That closes the last unexercised item on the validation list. The remaining gaps are not commands I
have skipped; they are measurements that need hardware or a second checkout:

| Gap | Why it is still open |
|---|---|
| TalkBack / VoiceOver passes | Needs a device with assistive tech; not available here. |
| Android visual verification of the 30 remaining `.uppercase()` sites | Needs an AVD to look at each screen before changing it. |
| A "before" screenshot set for these rounds | Needs a second worktree at the base commit plus a second seeded emulator run. |
| `assembleProdRelease` / R8 | Release signing needs the keystore secrets; the release workflow does this on a tag. |
---

# Round 15 — responsive, cross-platform and accessibility audit (2026-11-19)

**Base:** `main` @ `21b6925e` (v2.1.20). **Method:** every web finding below was measured in a real
browser (Chromium headless, Playwright) against the local emulators with the heavy QA dataset
(`scripts/seed-qa-data.mjs`: 306 rows, 16 categories incl. a 48-character German name,
seven-digit CHF amounts, German locale). The sweep is a new, re-runnable script,
`web/qa/responsive-audit.mjs`, so every number here can be reproduced.

## Viewport × screen coverage matrix (measured)

21 viewports × 3 tabs (Record with phone filters opened, Insights, Settings), dark theme; 5 of them
also in light. Checks per cell: horizontal page overflow, nested vertical scroll areas, focusable
targets < 24×24 CSS px, clipped control labels (type filter, dock), inputs < 16px on touch, and
Insights name truncation. Also: Record keyboard focus order at ≥768px, and a long-toast check at 320px.

| Viewports | Before | After |
|---|---|---|
| Phones 320×568, 360×640, 375×667, 390×844, 430×932 | settings toggle flagged¹; toast clipped at 320 | all pass |
| Tablet 600×900, 767×1024, 768×1024, 820×1180 | settings toggle flagged¹ | all pass |
| Laptop 1023×768, 1024×768, 1024×1366, 1280×800, 1366×768, 1439×900 | Insights cards split to 2×309px at 1024 | 1 card at 1024, 2 from 1280 |
| Wide 1440×900, 1600×1000, 1920×1080, 2560×1440 | focus order right→left; filter card scrolled inside itself (866/881px) at 1440×900 | all pass |
| Landscape phones 844×390, 932×430 | 13px amount/sort inputs on touch | all pass |
| Light theme 320, 768, 1024×768, 1024×1366, 1440, 1920 | same as dark | all pass |
| **Totals** | **252 pass / 36 fail** | **369 pass / 0 fail** (checks were added during the round) |

¹ A false positive in the first version of the script. The 18px checkbox sits inside a full-row
`<label>`, so its real hit area is the whole row. The script now counts the wrapping label.

200% / 400% zoom was **approximated, not exercised as browser zoom**. 400% of a 1280px window is a
320 CSS-px viewport, which is covered. 200% of 1280×800 is 640×400, which falls between the
600×900 and 844×390 cells (both covered). Only Chromium was run, not Firefox or WebKit.

## Known areas of concern — verdicts

| # | Concern | Verdict | Evidence |
|---|---|---|---|
| 1 | Wide Record DOM/visual focus order | **Confirmed, P1** | At ≥1440 the visual order was summary · list · filters, but Tab went summary → filters (x≈1105) → list (x≈361). `premium.css` placed `.record-filters` in grid column 3. |
| 2 | Toasts don't wrap | **Confirmed, P1** | `.toast-host { white-space: nowrap }`. At 320px the end of a German error sentence fell outside the toast. |
| 3 | Mobile filter inputs < 16px, small targets | **Confirmed, P1** | `.record-amount-input` / `.record-sort-select` were 13px text and 40px tall on touch (iOS focus-zoom). They were missing from the coarse-pointer list in `ios.css`. |
| 4 | Insights cards dense at tablet/laptop | **Confirmed, P2** | `.insights-breakdown` split by a viewport rule (≥1024px): two 309px cards at 1024, one 673px card at 1023. |
| 5 | Icon-only type filter | **Confirmed, P1** | Arrows stood for expense/income; the names were only in `title` tooltips, which touch never shows. |
| 6 | Small colour swatches (web) | **Partly confirmed, P3** | 34px with a 10px gap passes WCAG 2.5.8 (24px) but is below the 44px touch guideline. The same control on **Android** was a real defect (R15-D). |
| 7 | Onboarding dots overlap | **Confirmed, P2** | 8px buttons with `::before { inset: -18px }`, 18px apart: the 44px hit areas overlapped by 26px, and the button box itself was 8×8. |
| 8 | Sticky sidebars nest scrolling | **Already fixed at 768–1439; confirmed at ≥1440, P2** | Below 1440, `premium.css` already made the sidebar static. At 1440×900 the sticky filter card was capped at the window height and scrolled inside itself. |
| 9 | Cascade spread over ordered files | **Confirmed, P2 (maintainability)** | Example: `layout.css` declared a sticky sidebar at 768/1024 and `premium.css` cancelled all of it, leaving 25 dead lines. Removed in this round; the wider consolidation is still open (see recommendations). |
| 10 | E2E only on desktop Chromium | **Confirmed** | One project (`Desktop Chrome`); only `layout.spec.ts` and `recordFiltersMobile.spec.ts` set phone viewports. |

## Additional findings from the measurements

| ID | Finding | Severity | Evidence |
|---|---|---|---|
| R15-A | German dock label "einstellungen" truncated on **every** phone | P2 | `.bottom-nav-pill__label { max-width: min(4.25rem, 100%) }`: the label is 69px, the cap 68px. The pill had room from 320px up (pill ends at 237px, FAB starts at 243px). |
| R15-B | Toast live region mounted in the same render as its message | P2 (a11y) | `ToastHost` returned `null` when there was no message, so the `role=status` element and its text appeared together. Some screen readers skip such first announcements. |
| R15-C | Insights category names cut to one line at every width | P2 | The largest donut slice ("Haushaltsversicherung und Nebenkosten der Wohnung") was unreadable even on 566px cards. |
| R15-D | Android colour picker: 2 of 16 colours unreachable on 360dp phones | **P1 (Android)** | `ColorPickerGrid`: 8 × 36dp + 7 × 10dp = 358dp per row. The sheet's 20dp padding leaves 320dp on a 360dp phone, so `Row` measures the 8th swatch at 0dp. The swatches also had 36dp targets, no TalkBack label, no selected state, and a white selection ring that disappears on light swatches. |
| R15-E | Android icon picker doesn't announce which icon is selected | P2 (a11y) | Plain `.clickable`, with no `selectable` or role. |

## Implemented fixes

| Fix | What was wrong → what changed | Verified by |
|---|---|---|
| Wide Record order (1) | Columns are now **summary · filters · list** (`grid-template-columns: 300px 320px 1fr`) and follow DOM order, so reading, tab and visual order agree. The explicit `grid-column` placement was removed. | `responsive.spec.ts` › wide Record (column x-order and a Tab walk, at 1440 and 1920); sweep focus check at 1440–2560 |
| No inner scroll on wide side columns (8) | A side column is sticky only while it fits the window. New `hooks/useFitsViewport.ts` measures this with a ResizeObserver and sets `data-sticky`. A column taller than the window scrolls with the page instead of inside itself. Categories now collapse to "+N more" at all widths, so the filters column fits a 900px window. | Same spec asserts no overflowing scroll container; sweep at 1440×900 shows no nested scroll |
| Dead sticky CSS (9) | Removed the cancelled sticky rules from `layout.css` and the block that cancelled them from `premium.css`. Behaviour is unchanged. | Sweep results identical at 768–1439 |
| Toast (2, R15-B) | Messages wrap, up to 32rem wide. With an action on a narrow screen, the buttons move to a second line instead of squeezing the text to one word per line. The bottom offset is 24px from 768 up (no dock there). The live region is always mounted. | `responsive.spec.ts` › long toast (fits, not clipped, text ≥60% of the toast width, status region carries the text); fails on old code |
| Touch inputs (3) | The amount and sort fields joined the existing coarse-pointer 16px / 44px lists in `ios.css`. | Spec › phone filters; sweep landscape cells |
| Labelled type filter (5) | `IosSegmentedControl` has a new `showLabels` prop: icon above visible text, and the text is the accessible name. Labelled segments size to their content, so "einnahme" fits in a 280px column. | Spec › phone filters (labels visible, not clipped at 320px); sweep "control labels not clipped" at all widths |
| Insights breakdown (4) | A container query on `.insights-main` (`min-width: 44rem`) replaces the viewport breakpoint. | Spec › Insights (1 column at 1024, 2 at 1280); fails on old code |
| Category names (R15-C) | Names wrap to two lines before the ellipsis. | Sweep: truncated names went from 4/10 to 1/10 on phones, and from 1 to 0 at widths from 600px up |
| Onboarding dots (7) | Each step is a real 32×44 button with the dot drawn inside it, so there are no overlapping pseudo-element hit areas. Added a focus ring. | Spec › onboarding (each ≥24px, no overlap, the last dot selects the last step); fails on old code |
| Web swatches (6) | 40px on coarse pointers (50px pitch). | Code review only; the category editor isn't in the automated sweep |
| Dock label (R15-A) | Removed the cap; the label truncates only when its item really lacks room. | Probe at 320–430px: label 69/69px, no pill/FAB overlap; the existing `layout.spec.ts` overlap test passes |
| Android colour picker (R15-D) | Weighted cells, so a row never overflows at any width. 48dp minimum touch height, with the circle drawn up to 36dp inside. `selectable(role = RadioButton)` inside a `selectableGroup`, TalkBack label "Color n of 16" / "Farbe n von 16", and an `onSurface` selection ring. | `compileProdDebugKotlin`, `testProdDebugUnitTest`, `lintProdDebug` pass. **Not seen on a device.** |
| Android icon picker (R15-E) | `selectable(role = RadioButton)` + `selectableGroup`. | Same checks; not seen on a device |

## Accessibility assessment

* **Fixed:** focus order on wide Record (2.4.3), reliable toast announcements (4.1.3), target size
  of the onboarding steps (2.5.8), visible names on the type filter (label-in-name, 2.5.3, now holds
  by construction), toast reflow at 320 CSS px (1.4.10), and names, roles and selected state for the
  Android swatches.
* **Re-verified, unchanged:** skip link, `inert` inactive panels, focus-trapped editor and period
  sheet (existing e2e `addTransactionDiscard`, `periodSelector` and `settingsPickers` all pass), and
  chart text alternatives (Round 9).
* **Open:** no manual screen-reader pass (VoiceOver/TalkBack/NVDA) in this round. Settings uses
  native 18px checkboxes inside full-row labels. They comply, but a toggle styled as
  `role="switch"` would match the rest of the UI (P3).

## Android assessment

* **Strengths kept:** edge-to-edge with inset handling (24 inset call sites), `adjustResize` for the
  keyboard, `sp` text everywhere (it scales with font size), an 800dp content cap on tablets, a 640dp
  editor on wide screens, `Role.Tab` semantics on the bottom bar, and a non-interactive pager
  indicator (so the web's overlapping-dot problem doesn't exist on Android).
* **Fixed:** R15-D and R15-E above.
* **Needs a device or AVD:** look at the colour grid at 360dp and at the largest display size, and
  do a TalkBack pass of the category editor.
* **Recommendation (not implemented):** tablets, foldables and landscape phones get a centred phone
  column (≤800dp) with a bottom bar. A `NavigationRail` from 600dp wide (Material 3 adaptive /
  `NavigationSuiteScaffold`) would be the native match for the web's header navigation. It brings a
  new dependency and a layout change, so it deserves its own PR and device testing.

## Validation actually run

```
web  tsc --noEmit                          ok
web  lint:css (check-css-classes)          ok — 597 class tokens
web  lint:hooks (eslint)                   ok
web  vitest                                62 files / 690 tests passed
web  tsc -b && vite build                  ok (PWA precache 47 entries)
web  playwright (all e2e, emulators)       31 passed (25 existing + 6 new in responsive.spec.ts)
web  responsive.spec.ts against base src   5 of 6 fail as expected (the overflow guard passes on both)
web  qa/responsive-audit.mjs               before 252 pass / 36 fail → after 369 pass / 0 fail
app  compileProdDebugKotlin, testProdDebugUnitTest, lintProdDebug   BUILD SUCCESSFUL
```

Screenshots for every cell are in `docs/design-qa/responsive/{before,after}/`. They're local only:
`*.png` under `docs/design-qa` is gitignored.

Tooling note: this machine's Playwright cache holds a different Chromium build from the one
Playwright 1.64.1 expects. `PW_CHROMIUM=<path to chrome-headless-shell.exe>` is now an opt-in
override in `playwright.config.ts` and `qa/responsive-audit.mjs`; without it, nothing changes.

## Remaining recommendations (prioritised)

1. **P2 — CSS consolidation.** With nine ordered files, `pages.css` at ~4.7k lines and `premium.css`
   acting as the "master override", a rule's effect depends on load order (concern 9). Move rules
   into per-component sections as components are touched, and delete overridden declarations as in
   this round. Avoid a big-bang rewrite.
2. **P2 — Android adaptive navigation** (NavigationRail from 600dp), plus a device pass of R15-D/E.
3. **P2 — Cross-browser e2e.** Add a WebKit project (iOS Safari is where the 16px rule matters) and a
   `Pixel 7` device project for the phone specs, once CI has the browsers.
4. **P3 — Settings toggles** as styled switches. Also run `responsive-audit.mjs` against the category
   editor and the transaction sheet; today it covers the three tabs only.
