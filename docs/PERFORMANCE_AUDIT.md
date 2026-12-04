# Performance Audit & Benchmarks

> Measured build, caching, rendering, and synthetic scale performance across Web PWA (`web/`) and Android Compose (`app/`).

## 1. Web Production Bundle & PWA Caching (`vite build`)

Measured on Vite 8.3.5 + VitePWA 2.0.0 (`npm run build`):

| Metric | Baseline (Before) | Overhaul (After) | Change & Notes |
|---|---|---|---|
| Build time | `553ms` | `885ms` | Includes `virtual:pwa-register` + Workbox window chunk |
| Workbox precache entries | `43 entries` | `39 entries` (`1494.58 KiB`) | Excluded 6 heavy iOS `icons/splash-*.png` images from precache (`globIgnores`) |
| Main CSS bundle (`index-*.css`) | `24.76 kB` gzip | `25.92 kB` gzip (`154.27 kB` raw) | `+1.16 kB` gzip for High Contrast, Privacy Mode, Upcoming Bills, Recent Categories/Notes, CashFlow controls, and PWA update banner |
| Entry JS (`index-*.js`) | — | `13.49 kB` gzip (`39.53 kB` raw) | Lightweight shell; lazy chunks preloaded on `requestIdleCallback` |
| `SignedInApp` chunk | — | `18.99 kB` gzip (`64.76 kB` raw) | Record view + shell |
| `AddTransactionView` chunk | — | `6.51 kB` gzip (`19.71 kB` raw) | Lazy-loaded modal |
| `InsightsView` chunk | — | `8.53 kB` gzip (`30.02 kB` raw) | Lazy-loaded tab |
| `SettingsView` chunk | — | `19.52 kB` gzip (`73.63 kB` raw) | Lazy-loaded tab |
| `virtual_pwa-register` + `workbox-window` | Not loaded | `0.60 kB` + `2.20 kB` gzip | Lazy-imported inside `PwaUpdateBanner` `useEffect` |
| `react-vendor` / `firebase-core` / `firebase-firestore` | Split chunks | `68.26 kB` / `50.82 kB` / `154.24 kB` gzip | Long-term cacheable vendor chunks |

## 2. Web Synthetic Transaction Scale Benchmarks

Executed via `BENCH_VERBOSE=1 npx vitest run src/utils/performanceBenchmark.test.ts`:

| Dataset Size | Full Sort + Group | Filtered Record | Analytics Aggregation | Backup Create + Validate | CSV Export |
|---:|---:|---:|---:|---:|---:|
| `n = 100` | `27.8 ms` | `1.5 ms` | `2.7 ms` | `2.2 ms` (`20 KiB`) | `0.6 ms` |
| `n = 1,000` | `66.1 ms` | `10.0 ms` | `4.4 ms` | `4.0 ms` (`177 KiB`) | `2.7 ms` |
| `n = 10,000` | `77.8 ms` | `71.8 ms` | `21.6 ms` | `23.5 ms` (`1,748 KiB`) | `14.7 ms` |
| `n = 30,000` | `86.6 ms` | `71.4 ms` | `49.3 ms` | `62.2 ms` (`5,238 KiB`) | `40.8 ms` |

All 4 scale tiers passed latency budgets cleanly (`100` → `30,000` transactions).

## 3. Runtime & Rendering Optimizations Shipped

### Web PWA
- **Zero-wait offline writes (`expenseRepository.ts`):** Eliminated the 4-second `QUEUED_WRITE_GRACE_MS` delay when `isKnownOffline()` is true so offline edits and deletes resolve immediately into the queued-write state.
- **Zero-extra-read cross-tab bridge (`recordSessionStore.ts`):** Reuses already-loaded Record transactions for recent categories, recent notes, and duplicate-entry hints without issuing additional Firestore queries.
- **No runtime `eval()` or heavy parser deps:** Inline amount math (`amountExpression.ts`) is ~70 lines of pure integer-minor-unit arithmetic with zero external dependencies.

### Android Compose
- **Hoisted Canvas `Path` allocations (`Charts.kt`):** Moved `incomePath` and `expensePath` out of the `Canvas` draw lambda via `remember { Path() }` and `.reset()` per frame, avoiding per-frame GC churn during chart animations.
- **Memoized period computations (`BillsScreen.kt`, `RecordScreen.kt`):** Memoized `periodOptions`, `currentMonthRange`, `actualExpense` / `upcomingExpense` / `upcomingIncome` splits, and `CashFlowCard` totals keyed explicitly on inputs (`localDay`, `displayLocale`, `budgetExpenses`) to eliminate redundant recomposition work.
- **Stable `LazyColumn` keys (`SettingsScreen.kt`, `BillsScreen.kt`, `RecordScreen.kt`):** Added stable keys across Settings sections and flat Amount-sorted Record rows to avoid unnecessary item teardown/recreation.
- **Eliminated unnecessary neon blur/double-stroke passes (`Charts.kt`):** Removed multi-layer radial glow strokes on `IncomeExpenseOverviewChart`.
