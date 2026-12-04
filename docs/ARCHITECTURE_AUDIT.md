# Architecture Audit

> Source-level architecture inventory and structural assessment of Ausgegeben across Web PWA, Android Compose, Firebase, Telemetry Worker, and CI/CD.

## 1. Repository & Platform Architecture

| Component | Stack & Key Dependencies | Entry Points & State Management |
|---|---|---|
| **Web PWA** (`web/`) | React 19, TypeScript 5.9, Vite 8 (`vite-plugin-pwa`), Zustand 5, Lucide React | `src/App.tsx` → `SignedInApp.tsx` → `MainShell.tsx`; ViewModels (`useRecordViewModel`, `useAddTransactionViewModel`), Zustand stores (`authStore`, `preferencesStore`, `recurringStore`, `recordSessionStore`, `toastStore`, `queuedWrites`) |
| **Android App** (`app/`) | Kotlin, Jetpack Compose, Material 3, Hilt DI, WorkManager, DataStore, Navigation-less Pager + Overlay State | `MainActivity.kt` → `MainTabPager` (`RecordScreen`, `BillsScreen`, `SettingsScreen`) + modal overlays (`AddTransactionScreen`, `CategoryScreen`, `AuthScreen`, `OnboardingScreen`); ViewModels (`ExpenseViewModel`, `AddExpenseViewModel`, `InsightsViewModel`, `CategoryViewModel`, `RecurringViewModel`, `AuthViewModel`) |
| **Firebase Backend** | Cloud Firestore, Firebase Auth, Firebase Hosting, App Check | `firestore.rules`, `firestore.indexes.json`, `firebase.json` |
| **Telemetry Receiver** | Cloudflare Worker (`tools/error-endpoint/`) | Stateless rate-limited + App-Check-verified crash report sink with secret redaction |
| **Shared Contracts** | JSON tokens & cross-platform test fixtures | `design-tokens.json`, `testdata/money-parity.json`, `testdata/financial-parity.json` |

## 2. Structural Findings & Improvements

### 2.1 Process-Death & Lifecycle Restoration
- **Verified P0/P1 defect fixed (`AddExpenseViewModel.kt`):**
  1. Property initializers `private var baseline = currentSnapshot(...)`, `editLoadJob`, and `editingOriginal = null` were declared **below** `init { restoreDraft() }`. In Kotlin, property initializers execute in source order, meaning `baseline` and `editingOriginal` were silently overwritten immediately after `restoreDraft()` ran! Moving those declarations above `init` restored true process-death field-level patching and dirty-state tracking.
  2. `persistDraft()` could overwrite `KEY_CATEGORY_ID` with `null` before `categories` emitted its first non-empty list. Added `pendingRestoredCategoryId` so restored category selections survive cold starts cleanly.
- **Verified P1 defect fixed (`RecordScreen.kt`):** Local search/filter expanded toggles now use `rememberSaveable` so configuration changes (rotation, split-screen resize) preserve toolbar state.
- **Web draft preservation (`web/src/utils/draftStorage.ts`):** Unfinished new-transaction drafts persist in UID-scoped `sessionStorage` across accidental modal closes, navigation, and tab reloads, while clearing cleanly on save, discard, or account switch.

### 2.2 PWA Lifecycle & Caching (`web/`)
- **Verified P1 defect fixed (`PwaUpdateBanner.tsx`):** `vite.config.ts` configured `registerType: 'prompt'`, but the app never imported `virtual:pwa-register`, leaving updated Service Workers stranded in the waiting state indefinitely. Added `PwaUpdateBanner` wired to `registerSW` that prompts users when an update is ready and defers reload if `hasQueuedWrites()` or `hasCriticalOperations()` is active.
- **Verified P2 defect fixed (`vite.config.ts` & `index.html`):** Removed `orientation: 'portrait'` lock (WCAG 1.3.4 violation), excluded 6 heavy iOS splash PNGs from Workbox precache (reducing precache entries from 43 → 39), added manifest `id`, `categories: ['finance']`, and `"Add transaction"` shortcut (`/?action=add` handled in `MainShell.tsx`), and deduplicated conflicting `<meta name="theme-color">` tags.

### 2.3 Cross-Tab Coordination & Navigation
- **Web (`recordSessionStore.ts` + `MainShell.tsx`):** Zero-extra-read in-memory bridge shares recent transactions (for recent categories/notes/duplicate hints) and handles Insights → Record category drill-down and Insights → Settings budget anchor scrolling (`#settings-category-budgets`) without extra Firestore queries.
- **Android (`MainActivity.kt` + `AndroidManifest.xml`):** Enabled predictive back (`android:enableOnBackInvokedCallback="true"`), added `BackHandler` to `AuthScreen`, wired `BillsScreen` → `RecordScreen` category drill-down, and exposed `MainNavigationRail` with integrated Add FAB on wide screens.
- **Zero-regression static guards:** Web maintains automated CSS token checking (`lint:css` — 648 tokens), ESLint React Hooks (`lint:hooks`), telemetry guard (`lint:telemetry`), and prod-env guard (`test:prod-env`).
