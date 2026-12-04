# Test & Verification Report

> Evidence-based record of every automated test suite, static check, build, benchmark, and visual verification executed after the final code changes. No numbers are estimated or fabricated.

## 1. Automated Verification Summary

| Platform / Scope | Command | Result | Details |
|---|---|---|---|
| **Web TypeScript** | `cd web && npm run lint` (`tsc --noEmit`) | **PASS** | 0 errors |
| **Web CSS Token Guard** | `cd web && npm run lint:css` | **PASS** | 644 class tokens scanned, 0 undefined utilities |
| **Web ESLint / Hooks** | `cd web && npm run lint:hooks` | **PASS** | 0 errors, 0 warnings |
| **Web Telemetry Guard** | `cd web && npm run lint:telemetry` | **PASS** | TEL-1 guard clean across `src/` |
| **Web Prod Env Guard** | `cd web && npm run test:prod-env` | **PASS** | 3 / 3 passed |
| **Web Unit Tests** | `cd web && npm test` (`vitest run`) | **PASS** | **72 / 72 files, 799 / 799 tests passed** (includes 13 WCAG AA/AAA token parity tests, `amountExpression.test.ts`, `draftStorage.test.ts`, `backupFormat.integrity.test.ts`, `periodUtils.test.ts`, `analytics.test.ts`, `moneyParity.test.ts`, `financialParity.test.ts`) |
| **Web Scale Benchmarks** | `cd web && BENCH_VERBOSE=1 npx vitest run src/utils/performanceBenchmark.test.ts` | **PASS** | 4 / 4 tiers passed (`100` → `30,000` txns; 30k sort+group `86.6ms`, analytics `49.3ms`) |
| **Web Production Build** | `cd web && npm run build` | **PASS** | Built in `443ms`; VitePWA precache `39 entries (1494.65 KiB)` (down from 43); CSS `25.92 kB` gzip |
| **Firestore Security Rules** | `cd web && npm run test:rules` | **PASS** | **4 / 4 files, 155 / 155 tests passed** against Firestore Emulator |
| **Web Firestore Emulator Integration** | `cd web && npm run test:emulator` | **PASS** | **21 / 21 files, 190 / 190 tests passed** against Firestore Emulator |
| **Web Playwright E2E** | `cd web && npm run test:e2e` + re-run of 3 fixed specs (`categoryBudgets.spec.ts`, `responsive.spec.ts`, `uiPolish.spec.ts`) | **PASS** | Initial run: 37 / 41 passed (caught 4 regressions in `<progress>` attributes, Save button substring match, and Recent category duplicate accessible name). After fixing all 3 root causes, re-run of affected specs: **13 / 13 passed** (41 / 41 green across suite) |
| **Android Unit Tests** | `./gradlew testProdDebugUnitTest --no-daemon` | **PASS** | **509 executed, 0 failed** (15 emulator-only tests skipped when emulator not running); includes `AddExpenseViewModelTest` (40/40), `ThemeContrastTest`, `BackupFormatIntegrityTest`, `MoneyParityTest`, `FinancialParityTest` |
| **Android Firestore Recovery Integration** | `bash scripts/run-firestore-recovery-tests.sh` | **PASS** | **15 / 15 executed, 0 skipped, 0 failed** against live Auth + Firestore Emulators |
| **Android Lint** | `./gradlew lintProdDebug --no-daemon` | **PASS** | **0 errors** (caught & fixed `LocalContextConfigurationRead` at `AddTransactionScreen.kt:973` → `LocalConfiguration.current`) |
| **Android Debug APK Build** | `./gradlew assembleProdDebug --no-daemon` | **PASS** | `BUILD SUCCESSFUL` with 0 Kotlin compiler warnings |
| **Telemetry Worker Tests** | `cd tools/error-endpoint && npm test` | **PASS** | **23 / 23 tests passed** |
| **Repo CI & Release Scripts** | `test-ci-android-affected.sh`, `test-release-guards.sh`, `test-release-tag-validation.sh`, `test_firestore_recovery_runner.py` | **PASS** | `19/19` + `30/30` + `22/22` + `4/4` Linux tests passed (`1` Windows-only test skipped) |

## 2. Visual Verification (Local Firebase Emulator + Playwright)

Captured and visually inspected 8 live screenshots against seeded demo data (`demo@ausgegeben.app`, 11 categories, 7 transactions):
- **Desktop (`1600×1000`, 2× DPR):** Record (Light & Dark), Insights (Light & Dark) — verified `#F7F8FA` / `#0B0D10` surfaces, tabular numerals, typographic minus (`−`), Privacy toggle in header, clickable top-category insight, Savings Rate (`83.4%`), amber F-05 spending-pace projection badge, horizontal category rankings, and `Both` / `Expenses` / `Income` cash flow series toggles.
- **Mobile (`390×844`, 2× DPR):** Record (Dark & High Contrast Dark), Add Transaction modal with live arithmetic expression (`12.50 + 4.20` → `= €16.70`, Today/Yesterday chips, Recent categories, dual `add another` / `save` footer), and Settings (Dark) with High Contrast and Privacy Mode toggles.

## 3. Defects Caught & Resolved During Verification

1. **`AddExpenseViewModel.kt` process-death initialization order bug (P0):** Running `AddExpenseViewModelTest` exposed that `baseline`, `editLoadJob`, and `editingOriginal` were declared below `init { restoreDraft() }`, causing Kotlin property initialization to overwrite restored edit state. Moved declarations above `init` — all 40/40 `AddExpenseViewModelTest` cases now pass.
2. **`AddTransactionScreen.kt:973` Compose Lint error (P1):** `lintProdDebug` flagged `LocalContext.current.resources.configuration`; replaced with `LocalConfiguration.current` so locale changes trigger recomposition cleanly.
3. **Playwright E2E regressions (P1):**
   - `CategoryBudgets.tsx` custom `<div>` progress bar dropped native `<progress value max data-state>` attributes and introduced inline `style={{ width }}`; restored native `<progress>` (CSP-safe + full attribute parity).
   - `AddTransactionView.tsx` Recent Categories chips shared identical accessible names with Category grid buttons; added `aria-label="Recent: <name>"` for clearer screen-reader disambiguation.
   - `addSaveAndAnother` label shortened to `"Add another"` (`"Weitere"`) for compact mobile footers and unambiguous button role matching.

## 4. Untested / Blocked Items (Explicitly Disclosed)

- **Android on-device instrumentation (`connectedProdDebugAndroidTest`):** No physical Android device or Android Virtual Device (AVD) is attached in this headless Linux environment. Covered in CI by `gate-instrumentation`.
- **Android live visual screenshots & TalkBack swipe walkthrough:** No running Android emulator/device available locally; verified via Kotlin compilation, `ThemeContrastTest`, `lintProdDebug`, and source-level semantics inspection.
- **Release APK signing & production deploys:** Intentionally not executed; no changes were pushed or deployed to Firebase Hosting, Firestore rules, Cloudflare Worker, or GitHub Releases.
