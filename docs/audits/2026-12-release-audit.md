# Ausgegeben — release audit and working log (2026-12)

**Base commit:** `6089a2c5` (`main`, tag `v2.2.1`, working tree clean) · **Working branch:** `release/v2.2.2` (local only)
**Release:** v2.2.2 (released 2026-12-08). Notes, migration, rollout, rollback and the publication checklist are in [`docs/releases/v2.2.2.md`](../releases/v2.2.2.md).
**Follow-up:** v2.3.0 (released 2026-12-09; I3, I13, I15), notes in [`docs/releases/v2.3.0.md`](../releases/v2.3.0.md), gate run in §2b. v2.4.0 (released 2026-12-10; Compose deprecations #226, part of I15, and phone landscape #227, I17), notes in [`docs/releases/v2.4.0.md`](../releases/v2.4.0.md), gate run in §2c.
**Host:** Linux, Node 24.22.3, npm 11.19.1, OpenJDK 21.0.13.1, Android SDK 37, Playwright Chromium.

This file is the persistent log for the December 2026 release audit. It is written so the
work can be resumed after a context break: the checklist at the end is the source of truth
for what is done. Nothing in this audit was pushed, tagged, deployed or published, no
production data was read or written, and every test used synthetic data on local
emulators (a dedicated AVD and Firebase emulators on ports separate from other projects).

---

## 1. Baseline (v2.2.1, before any change)

| Gate | Command | Exit | Result |
|---|---|---|---|
| Web install | `cd web && npm ci` | 0 | |
| Typecheck | `npm run lint` | 0 | |
| CSS class lint | `npm run lint:css` | 0 | |
| Telemetry lint | `npm run lint:telemetry` | 0 | |
| Hooks lint | `npm run lint:hooks` | 0 | |
| Prod env guard | `npm run test:prod-env` | 0 | |
| Web unit tests | `npm test` | 0 | 72 files / 799 tests passed |
| Web build | `npm run build` | 0 | 39 precache entries (1494 KiB); `firebase-firestore` 531 kB / 154 kB gzip |
| npm audit | `npm audit --audit-level=high` | 0 | 0 high/critical; 3 moderate dev-only (`@opentelemetry/core` via `firebase-tools`) |
| Android unit | `./gradlew testProdDebugUnitTest` | 1 | 525 tests, **15 failed**: `FirestoreEmulatorRecoveryTest` attached to another project's emulator on 8080/9099 (I4 below); no product test failed |
| Android lint | `./gradlew lintProdDebug` | 0 | 0 errors, 62 warnings |
| Firestore rules | `npm run test:rules` (isolated ports) | 0 | 155 passed |
| Emulator integration | `npm run test:emulator` (isolated ports) | 0 | 190 passed |
| Playwright e2e | `npm run test:e2e` (isolated ports) | 0 | 41 passed |

The default emulator ports were held by an unrelated local project, so emulator gates
used `firebase.emulator.alt.json` (auth 9399, Firestore 8380) through
`firebase emulators:exec --config ../firebase.emulator.alt.json`. The env overrides that
make this possible are part of this release (I4).

---

## 2. Release candidate run (v2.2.2)

Run on 2026-12-08 at `a1a2a592` (plus this file), from `web/` unless noted. Emulator
gates use `npx firebase emulators:exec --config ../firebase.emulator.alt.json …` with the
same `--only` and `--project` as the npm scripts.

| Gate | Command | Exit | Result |
|---|---|---|---|
| Typecheck | `npm run lint` | 0 | PASS |
| CSS class lint | `npm run lint:css` | 0 | PASS |
| Telemetry lint | `npm run lint:telemetry` | 0 | PASS |
| Hooks lint | `npm run lint:hooks` | 0 | PASS |
| Prod env guard | `npm run test:prod-env` | 0 | PASS |
| Web unit tests | `npm test` | 0 | PASS: 73 files / 805 tests (baseline 799; +6) |
| Web build | `npm run build` | 0 | PASS: 39 precache entries (1495 KiB); `firebase-firestore` 531 kB / 154 kB gzip |
| npm audit | `npm audit --audit-level=high` | 0 | PASS: 0 high/critical; 3 moderate dev-only (I14). After the I14 override: 0 vulnerabilities, and lint, unit (805), build, rules (155), emulator (190), e2e (41) and Android recovery (15/15) pass again |
| Firestore rules | `vitest.rules.config.ts` in `emulators:exec --only firestore` | 0 | PASS: 4 files / 155 tests |
| Emulator integration | `vitest.emulator.config.ts` in `emulators:exec --only firestore` | 0 | PASS: 21 files / 190 tests |
| Playwright e2e | `npx playwright test` in `emulators:exec --only auth,firestore` | 0 | PASS: 41 tests (two expected "could not reach backend" logs come from the offline tests) |
| Android recovery | repo root: `RECOVERY_INTEGRATION_REQUIRED=true ./gradlew testProdDebugUnitTest --tests '*FirestoreEmulatorRecoveryTest*'` in `emulators:exec --only auth,firestore` | 0 | PASS: 15/15 scenarios, 0 skipped. Run directly because the runner script needed the default ports (I5). After the I5 fix, `RECOVERY_FIREBASE_CONFIG=firebase.emulator.alt.json bash scripts/run-firestore-recovery-tests.sh` also passed 15/15 and released its ports; the runner self-tests pass (4, 1 Windows-only skipped) |
| Android unit | `./gradlew testProdDebugUnitTest` | 0 | PASS: 528 tests, 0 failed, 15 skipped (the emulator scenarios above); rerun after `e985b9fb` after the I11/I12 fixes and after the I15/I17 changes with the same result |
| Android lint | `./gradlew lintProdDebug` | 0 | PASS: 0 errors, 62 warnings (I15); 63 on the rerun after the I11/I12 fixes, none on the changed lines; **48** after the I15 cleanup |
| Android debug APK | `./gradlew assembleProdDebug` | 0 | PASS |
| Android release (R8) | `./gradlew assembleProdRelease` | 1 → see next row | In the main checkout the owner's local `keystore.properties` points at a keystore that is not on this machine, so `validateSigningProdRelease` fails after R8 completes. Not a code defect |
| Android release, unsigned | `./gradlew assembleProdRelease` in a clean worktree with no `keystore.properties` | 0 | PASS: `app-prod-release-unsigned.apk`, 7.4 MB, versionName 2.2.2, versionCode 20202 (> 2.2.1). Unsigned by design here; CI signs it |


## 2b. Release candidate run (v2.3.0)

Run on 2026-12-09 at `b2436cb5` plus the version bump and this file, on `release/v2.3.0`,
the same way as §2 (alt emulator ports).

| Gate | Command | Exit | Result |
|---|---|---|---|
| Typecheck, CSS, telemetry, hooks lint | `npm run lint`, `lint:css`, `lint:telemetry`, `lint:hooks` | 0 | PASS |
| Prod env guard | `npm run test:prod-env` | 0 | PASS |
| Web unit tests | `npm test` | 0 | PASS: 73 files / 810 tests |
| Web build | `npm run build` | 0 | PASS: 38 precache entries (1476 KiB) |
| npm audit | `npm audit --audit-level=high` | 0 | PASS: 0 vulnerabilities |
| Firestore rules | `vitest.rules.config.ts` in `emulators:exec --only firestore` | 0 | PASS: 4 files / 155 tests |
| Emulator integration | `vitest.emulator.config.ts` in `emulators:exec --only firestore` | 0 | PASS: 21 files / 190 tests |
| Playwright e2e | `npx playwright test` in `emulators:exec --only auth,firestore` | 0 | PASS: 41 tests |
| Android recovery | `RECOVERY_FIREBASE_CONFIG=firebase.emulator.alt.json bash scripts/run-firestore-recovery-tests.sh` | 0 | PASS: 15/15, 0 skipped |
| Android unit, lint, debug APK | `./gradlew testProdDebugUnitTest lintProdDebug assembleProdDebug` | 0 | PASS: 533 tests, 0 failed, 15 skipped (the emulator scenarios above); lint 0 errors, 29 warnings |
| Android R8 | `./gradlew :app:minifyProdReleaseWithR8` | 0 | PASS |
| Android release, unsigned | `./gradlew assembleProdRelease` in a clean worktree with no `keystore.properties` | 0 | PASS: `app-prod-release-unsigned.apk`, 7.8 MB, versionName 2.3.0, versionCode 20300 (> 20202), targetSdk 37, no `ACCESS_LOCAL_NETWORK` permission. Unsigned by design here; CI signs it |

Manual checks for the three changes are in their rows (I3, I13, I15): the pace card on an
Android AVD and the web app, computed-style and screenshot comparison of 104 web screens,
and an upgrade install over v2.2.2 on an API 37 AVD against the local emulators. Not
verified here: a real phone, an Android 17 phone's local-network prompt behaviour for
release builds (they make no local-network connections), and iOS Safari.

---

## 2c. Release candidate run (v2.4.0)

Run on 2026-12-09 at `5e9f3fec` plus the version bump and release notes, on `release/v2.4.0`,
the same way as §2 (alt emulator ports).

| Gate | Command | Exit | Result |
|---|---|---|---|
| Typecheck, CSS, telemetry, hooks lint | `npm run lint`, `lint:css`, `lint:telemetry`, `lint:hooks` | 0 | PASS |
| Prod env guard | `npm run test:prod-env` | 0 | PASS |
| Web unit tests | `npx vitest run` | 0 | PASS: 73 files / 814 tests |
| Web build | `npm run build` | 0 | PASS: 38 precache entries (1476 KiB) |
| npm audit | `npm audit --audit-level=high` | 0 | PASS: 0 vulnerabilities |
| Firestore rules | `vitest.rules.config.ts` in `emulators:exec --only firestore` | 0 | PASS: 4 files / 155 tests |
| Emulator integration | `vitest.emulator.config.ts` in `emulators:exec --only firestore` | 0 | PASS: 21 files / 190 tests |
| Playwright e2e | `npx playwright test` in `emulators:exec --only auth,firestore` | 0 | PASS: 41 tests |
| Android recovery | `RECOVERY_FIREBASE_CONFIG=firebase.emulator.alt.json bash scripts/run-firestore-recovery-tests.sh` | 0 | PASS: 15/15, 0 skipped |
| Android unit, lint, debug APK | `./gradlew testProdDebugUnitTest lintProdDebug assembleProdDebug` | 0 | PASS: 544 tests, 0 failed, 15 skipped (the emulator scenarios above); lint 0 errors, 29 warnings; 0 compiler warnings |
| Android R8 | `./gradlew :app:minifyProdReleaseWithR8` | 0 | PASS |
| Android release, unsigned | `./gradlew assembleProdRelease` in a clean worktree with no `keystore.properties` | 0 | PASS: `app-prod-release-unsigned.apk`, 7.5 MB, versionName 2.4.0, versionCode 20400 (> 20300), targetSdk 37, no `ACCESS_LOCAL_NETWORK` permission. Unsigned by design here; CI signs it |

Manual checks for the changes are in their PRs and rows: #226 (typing, sheets and pickers on
an API 37 AVD), #227 and I17 (landscape and rotation), #231 (pace on web and Android with a
pending bill), #232 (the upcoming bills card), and §9 (web backup, offline, WebKit at iPhone
sizes). Not verified here: a real phone, an upgrade install over v2.3.0, and iOS Safari on a
real iPhone.

---

## 3. Issue register

Severity: **P0** data loss or security exposure in normal use · **P1** wrong data or a
broken core flow · **P2** misleading output or a broken secondary flow · **P3** polish,
maintainability, tooling.

| ID | Sev | Area | Finding | Root cause | Status / evidence |
|---|---|---|---|---|---|
| I1 | P1 | Android sync | Signing in on a fresh install overwrote the account's preferences on every device (reproduced: monthly budget 2000 → null). | Pre-sign-in onboarding stamps a current revision, so last-write-wins preferred the device's defaults over the account document. | **Fixed** `889a8391`. Preferences are bound to the account that last synced them (sealed key, cleared on sign-out); an unbound device takes the server document first. Tests: `PrefsLwwTest` (2 new), `PreferenceManagerTest` (1 new). Re-verified on the AVD: the budget stays €2,000 locally and in Firestore. |
| I2 | P2 | Web Record | "Upcoming scheduled bills" counted one occurrence per template (a weekly bill counted once in 30 days) and printed raw ISO dates. | The card read `nextDate` only. | **Fixed** `ff30ebf0`. `upcomingRecurringExpenses` enumerates occurrences with the materializer's arithmetic and sums minor units; 5 new tests. |
| I3 | P2 | Insights (both) | Spending pace extrapolates one-off bills: rent on the 1st projects €5,259.77 for a month that will end near €1,500. | Linear `spent / elapsedDays × daysInMonth` with no notion of fixed or recurring costs. | **Fixed in v2.3.0 (#221).** Rows matching an enabled monthly or yearly template (category and amount) are counted once, and only the rest is extrapolated; the card notes the amount. Parity cases `spendingPace` and `fixedCost` in `testdata/financial-parity.json`. Bills without a template are still extrapolated. |
| I4 | P3 | Test tooling | A plain Android unit-test run attached to any emulator on 8080/9099 and failed 15 scenarios; web suites and seeds could not run beside another Firebase project. | Hard-coded hosts; the suite gated on a port probe. | **Fixed** `73899c0d`. Hosts come from `FIREBASE_AUTH_EMULATOR_HOST` / `FIRESTORE_EMULATOR_HOST`; the suite is opt-in (`RECOVERY_INTEGRATION_REQUIRED=true` or the env var). |
| I5 | P3 | Tooling | `scripts/firestore_recovery_runner.py` still hard-codes 8080/9099/4400/4500/9150 and fails closed when they are taken. | Ports in a constant. | **Fixed.** Ports come from the Firebase config named by `RECOVERY_FIREBASE_CONFIG` (default `firebase.json`, same ports as before); the runner passes the test the matching emulator hosts. Verified 15/15 on the alternate config. |
| I6 | P3 | Web copy | v2.2.0 labels broke the lowercase interface voice (en + de). | New keys added without the convention. | **Fixed** `73899c0d`; regression test in `src/i18n/index.test.ts`. |
| I7 | P3 | Web layout | Long German category names split mid-word on 360 px phones. | No hyphenation or clamp on `.transaction-row__title`. | **Fixed** `73899c0d` (hyphens + 2-line clamp). |
| I8 | P3 | Web layout | Amount-range placeholders truncated in the desktop filter column; `<select>` rendered in the system font; desktop day headers as tall as rows. | Long placeholder strings; the font reset missed `select`; header padding. | **Fixed** `73899c0d`. |
| I9 | P3 | Web Settings | Category-budget picker chips were small, with no instruction. | | **Fixed** `73899c0d` (44 px targets, hint linked with `aria-describedby`). |
| I10 | P3 | Tooling | The screenshot script forced a theme through the synced preference and left it set on the account, so later captures (including Android's "light" set) rendered dark. | The theme is a cloud preference. | **Fixed** in this release: the script restores `system` afterwards. |
| I11 | P3 | Android Record | The day header reads "07 Dec Mon"; web reads "Mon, Dec 07". | Fixed pattern `dd MMM EEE`. | **Fixed.** The header uses the locale's best pattern for weekday, day and short month, the same ICU skeleton the web's `Intl.DateTimeFormat` resolves. Checked on the AVD: "Mon, Dec 07" in English, "So., 06. Dez." in German, as on the web. |
| I12 | P3 | Android | The delete undo snackbar uses `SnackbarDuration.Short` (about 4 s). A confirmation dialog comes first, so losing data takes two deliberate steps. | | **Fixed.** `SnackbarDuration.Long` (about 10 s); the delete is committed when it closes, as before. Checked on the AVD: the bar stayed past 14 s of polling, Undo tapped at 9 s restored the row, and the row was still there 15 s later. |
| I13 | P3 | Maintainability | Web CSS is 8,540 lines across 10 files with overlapping layers (`pages.css`, `premium.css`, `layout.css`); 24 docs in `docs/` plus 8 root reports overlap. | Accretion across audits. | **Fixed** in two steps. 19 dated reports moved to `docs/archive/<date>/` (link check: 0 broken). 344 CSS rules whose classes no source file uses were removed (8,540 → 7,911 lines; precache 1,495 → 1,476 KiB). 65 phone, tablet and desktop screenshots before and after match apart from the same clock-area pixels that differ between two unchanged runs; lint, unit (805), build, rules (155), emulator (190) and e2e (41) pass. Then 18 declarations that a later rule with the identical selector always overrides were removed (no visual change, gates pass). **Override layers folded in v2.3.0 (#222).** `brand.css`, `oled.css`, `polish.css`, `ios.css` and `premium.css` are gone; each of their 222 rules was merged into, or placed directly after, the component rule it overrides in `global.css`, `layout.css` or `pages.css`, at a position checked against specificity, property overlap and which classes appear together in the rendered app (7,875 → 7,797 lines in 4 files). Verification: computed styles of every element and pseudo-element on 104 screens (8 theme and viewport combinations) are identical before and after; screenshots match apart from a sub-pixel text offset on the Record screen's scheduled-bills card that the original CSS also shows between two unchanged runs. Lint, unit (810), build, rules (155), emulator (190), e2e (41) and the recovery suite (15) pass; built CSS +226 B (+51 B gzip), precache unchanged at 38 entries. |
| I14 | P3 | Dependencies | 3 moderate advisories in dev-only `firebase-tools` → `@opentelemetry/core`. | `firebase-tools` 15.x still requires `@google-cloud/pubsub` ^5; npm's own fix is a downgrade to `firebase-tools` 14.23. | **Fixed** with an npm override to `@google-cloud/pubsub` ^6.5.0 (pulls `@opentelemetry/core` 2.12). Dev-only; `firebase-tools` uses pubsub only for its Pub/Sub emulator, which this project does not run. Remove the override once `firebase-tools` moves to pubsub 6. |
| I15 | P3 | Android lint | Warnings, 0 errors (count in §2). | Mostly dependency-version and unused-resource notices. | **Fixed** (63 → 29; the rest are left on purpose, listed below). First pass (63 → 48): removed 9 unused strings (en and de), made the category count a plural, used `toUri()`, dropped a redundant activity label and an empty `super.onCleared()` call. **v2.3.0 (48 → 29, #223):** AGP 9.5.3, Gradle 9.9.3, Compose BoM 2026.12 (compileSdk 37.1, which it requires), lifecycle 2.11, activity 1.13, DataStore 1.3, WorkManager 2.12, Hilt 2.61, KSP 2.3.14, Firebase BoM 35.2.0 and targetSdk 37. Kotlin stays at 2.4.20 because Hilt 2.61 cannot read Kotlin 2.5 metadata (1 warning left). With targetSdk 37, Android 17 makes connections to the emulator host `10.0.2.2` time out without `ACCESS_LOCAL_NETWORK`, so the debug manifest now declares it and the emulator docs and screenshot script grant it; release builds do not declare it. Unit (533), lint, assemble and release R8 pass; upgrade-installed over v2.2.2 on an API 37 AVD against the local emulators: sign-in, sync, Insights, a settings write and the reminder job work, no crashes. Compose 1.13 deprecates `rememberModalBottomSheetState`, value-based `BasicTextField`, `PasswordVisualTransformation` and `confirmValueChange`; **moved off all four for v2.4 (#226)**, so the build has no Kotlin deprecation warnings. Left on purpose: the debug-only reflection for emulator properties, API-33 manifest attributes that older Android ignores, the Compose `modifier` parameter order (21, style only), and `isWideScreen()` reading the screen size. |
| I16 | P2 | Android debug / test isolation | In a debug build routed at local emulators, signing out and back in within one process sent every listener to the real Firebase project with an emulator token. The backend rejected them (nothing read or written) and the app showed "Cloud sync failed" until restarted. Found during the follow-up checks; before the fix it happened on two sign-ins of the test session. | Sign-out terminates Firestore and installs a fresh instance; `useEmulator` was applied only to the first one. | **Fixed** `e985b9fb`. The fresh instance is routed to the same emulator. Release builds never use emulators and were not affected. Verified: two sign-out/sign-in cycles in one process, data loads, no denials after sign-in. |
| I17 | P3 | Android landscape (phone) | In phone landscape the summary card fills the short viewport, so transactions start below the fold. | Card height is not adapted to compact heights. | **Improved.** Windows under 480 dp tall get a compact card: net, earned and spent on one row, transfers and top category on another (about 700 → 375 px on the AVD). The filter bar now starts on the first screen; the first rows are still just below it. Portrait is unchanged (checked on the AVD). **Fixed for v2.4:** windows at least 600 dp wide and under 480 dp tall show the title, summary card and budget in a 320 dp side pane that scrolls on its own; the toolbar and the first transactions start at the top of the list beside it. Portrait and tablets are unchanged (checked on the AVD). |

No P0 was found.

---

## 4. Feature parity (deltas, also in `docs/FEATURE_PARITY.md`)

- **Upcoming scheduled bills card:** web only. Android shows upcoming current-month items
  in the summary and in the recurring manager. Recorded as a known difference.
- **New-device preferences:** both clients now let the account's settings win the first
  sync (web already merged pre-read edits field by field; Android fixed by I1).
- **Monthly budget bar:** on both. On Android it appears for the "This month" period, as on web.
- **Totals:** identical on both clients for the same account (§6).

## 5. Design-system assessment

- The shared tokens (`design-tokens.json` → `tokens.ts` / `ThemePalettes.kt`) hold up: the
  same account renders the same hierarchy, colours and figures on both clients in light
  and dark (`docs/screenshots/`).
- The lowercase interface voice on web is a deliberate identity and is now pinned by a
  test. Android uses sentence case, which is idiomatic there, so each platform is consistent.
- The weak point was the web CSS (I13): several layers restyled the same components, which
  is how the `select` font and the day-header spacing drifted. v2.3 folds those layers into
  the component files, so each component's variants sit next to its base rules.
- Touch targets: the web budget picker is now 44 px (I9); Android keypad keys are 48 dp.

## 6. Financial, offline, recurring and backup verification

**Hand reconciliation (synthetic account, December 2026):** earned €3,024.99 − spent
€1,357.33 = net €1,667.66 on both clients. Bills €1,039.25 is 77% of spending (76.6%).
The monthly budget reads €1,357.33 / €2,000 = 67.9%. Category budgets read Shopping
129.99/150 (87%), Dining 58.70/120 (49%) and Groceries 62.40/300 (21%), identical on both
clients. A second, heavier German dataset also reconciled (category sums, percentages,
net, savings rate).

**Integer money:** both clients convert with `toMinorUnits`/`fromMinorUnits` and sum
integers. Shared fixtures in `testdata/` run in both suites. The rules reject sub-cent
and ≥ 1e9 amounts.

**Sync (manual, AVD and web against the same emulator project):** an Android add shows
up on web and a web add shows up on Android. An Android edit from 7.89 to 8.50 is stored
and shown. Delete followed by undo restores the row. Delete without undo removes the
Firestore document once the undo window closes.

**Recurring:** templates seeded on web appear on Android with the correct next dates.
Pause writes `enabled: false` and resume restores it. Deterministic receipts, the 20-step
catch-up bound and concurrent materialization are covered by the emulator suite (§2).

**Offline and restore:** the emulator integration suite (TCP-proxy network cuts, restore
failure injection, lease fencing) and the 15 Android recovery scenarios pass. On the
Android AVD, a manual backup export → replace-restore and an airplane-mode add →
reconnect both behaved exactly as designed (§8).

## 7. Security and privacy assessment

- Firestore rules are unchanged since v2.2.1 and pass the full emulator suite (ownership,
  schema, cent precision, revisions, restore fencing).
- The new Android key goes through the existing sealed-preferences path and is cleared
  with the rest of the account state on sign-out.
- No logging was added. The new code paths do not put amounts, notes or identifiers into
  diagnostics.
- Screenshots and seeds use a synthetic, emulator-only account. No real records were opened.
- The Spark plan is preserved. App Check enforcement is unchanged (not enforced, by
  design). No new services and no paid infrastructure.

## 8. Journeys

| Journey | Platform | Result | Notes |
|---|---|---|---|
| Sign in, onboarding skipped | Android, web | PASS | Synthetic account on emulators |
| New device keeps account settings | Android | PASS | I1, reproduced before the fix and re-verified after |
| Add expense (keypad, category, note) | Android | PASS | €12.34 Dining stored as 12.34 |
| Add expense (form) | Web | PASS | |
| Sync Android → web, web → Android | Both | PASS | Same emulator project, live listeners |
| Edit amount | Android | PASS | 7.89 → 8.50 reached Firestore |
| Delete with confirmation, undo | Android | PASS | Undo restores the row; without undo the document is removed |
| Monthly budget bar | Both | PASS | 67.9% / 68.5% after the sync test row, both correct |
| Category budgets | Both | PASS | Identical figures |
| Recurring manager list, pause, resume | Android | PASS | `enabled` toggles in Firestore |
| Upcoming scheduled bills | Web | PASS | Every occurrence in 30 days; readable date |
| Insights totals and percentages | Both | PASS | Hand-reconciled (§6) |
| Spending pace | Both | PARTIAL | Correct arithmetic, misleading with early one-off bills (I3) |
| Light and dark themes | Both | PASS | `docs/screenshots/` |
| Responsive web 360 / 390 / 1280 / 1440 / 1600 px | Web | PASS | Plus e2e `responsive.spec.ts`, `layout.spec.ts` |
| Backup export / replace restore | Android | PASS | Export (schema v3: 40 transactions, 10 categories, 3 budgets, 3 templates) → add a probe row, delete one → replace. Preview counts were exact; afterwards 40 documents, probe gone, deleted row back, totals €1,667.66 / 67.9%, safety snapshot written, lease `COMPLETED` |
| Offline write then reconnect | Android | PASS | Airplane mode: add €3.33 → shown with "Pending sync", totals updated locally, nothing on the server; reconnect → uploaded within 15 s, badge cleared |
| Sign out and back in without restarting | Android | PASS after fix | I16 |
| Upgrade from v2.2.1 on a real phone | Android | BLOCKED | No device approved for testing; rollout step 3 |
| Signed release install | Android | BLOCKED | Release keystore not on this machine; CI signs |
| Large fonts (200%) | Android | PASS | Record, Insights and Settings wrap; nothing truncated |
| Phone landscape | Android | PASS | Navigation rail; I17 cosmetic |
| Tablet 1600×2560 @320 dpi, portrait and landscape | Android | PASS | Navigation rail and wide layout; emulated by resizing the AVD, not a tablet image |

## 9. Evidence and what was not verified

**Evidence:** README screenshots in `docs/screenshots/` were regenerated from the synthetic
account by `web/scripts/capture-screenshots.mjs` and `scripts/capture-android-screenshots.mjs`.
The v2.2.1 screenshots (the "before") remain in git history at `6089a2c5`. Raw AVD
captures from the manual journeys sit in the git-ignored `.artifacts/2026-12-audit/`.
The per-fix before/after web captures taken during the audit were lost in a scratch-folder
cleanup between sessions; the fixes they showed are each covered by tests or by the
regenerated screenshots.

**Not verified:**

- Signed release APK: the production keystore is not on this machine, so the locally
  built release artifact is unsigned. CI signs and verifies it at release time.
- Upgrade in place from v2.2.1 on a real phone (rollout step 3).
- iOS Safari on a real iPhone. Only the WebKit engine stand-in below was run.

**Checked afterwards (2026-12-09), web in a real browser:** a Playwright-driven Chromium session clicked through the dev build (`vite --mode emulator`) against the local emulators with the synthetic demo account; the script was not committed.

- Backup: the Settings export produced `ausgegeben-backup-<date>.json` (40 transactions, 10 categories). After one transaction was deleted and another edited (62.40 → 70.00), "add data from json backup" brought the deleted row back and reverted the edit (net €1,667.66 again). After a further edit, "replace all data with json backup" showed its preflight (0 transactions to remove), reported success, and the restored data survived a reload.
- Offline: with the browser offline, a new transaction (12.34) and an edit (62.40 → 64.00) showed at once with "pending sync" tags and the "changes waiting to sync" and "no internet connection" banners, and did not reach the emulator. Back online, both were on the server within 30 s, and a second browser that never saw them loaded them (net €1,667.66 − 12.34 − 1.60 = €1,653.72).
- WebKit as a stand-in for Safari: the full Playwright suite on `main` (c753d260), run in Linux WebKit from the official Playwright Docker image (v1.65.1) at three sizes: Desktop Safari, iPhone SE (3rd gen) and iPhone 15 Pro Max. 119 of 123 passed, including the mobile filter-sheet suite at both iPhone sizes. The four failures are not app defects:
  - Two desktop tests (`layout.spec.ts` at 768 px, `responsive.spec.ts` at 1440 px) failed because Linux WebKit draws a 5 px classic scrollbar, and WebKit evaluates width media queries without it. At exactly 768 or 1440 px the next layout starts 5 px later, so the phone dock or the two-column Record layout is still showing. iOS Safari and default macOS Safari use overlay scrollbars, so this doesn't happen there. With "always show scrollbars" on macOS, the switch moves by a few pixels, and both layouts are valid at that width.
  - `recordFilters.spec.ts` timed out at both iPhone sizes. It is a desktop-layout test (the filter chips sit in the sidebar), and on phones they are in a sheet. The phone version of that flow, `recordFiltersMobile.spec.ts`, passed at both sizes.

  This covers the engine, not the device: there is no iOS browser UI, on-screen keyboard, real touch input or Safari storage policy.
- The same account shows the same totals and the same upcoming bill on web and Android (net €1,667.66, earned €3,024.99, spent €1,357.33; rent €950.00 due 1 January).

---

## Checklist

- [x] Repository discovery (branch, tags, docs, CI, toolchain)
- [x] Baseline web gates
- [x] Baseline Android gates
- [x] Rules / emulator / e2e baseline
- [x] Audit + issue register
- [x] Fixes with regression tests
- [x] Visual evidence (see §9 for what was lost)
- [x] README + screenshots
- [x] Release candidate prep (`docs/releases/v2.2.2.md`, version 2.2.2, no tag)
- [x] v2.3.0 release candidate prep (`docs/releases/v2.3.0.md`, version 2.3.0, no tag; gates in §2b)
- [x] Final verification (§2; open items in §3 and §9)
