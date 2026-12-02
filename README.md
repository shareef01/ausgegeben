# Ausgegeben — Personal Finance Tracker

**Ausgegeben** is an offline-capable, cross-platform personal finance tracker I built for Android and the web.

I built Ausgegeben because I wanted a fast, private, and distraction-free tool to track my day-to-day spending, monthly budgets, and recurring bills across my phone and laptop without relying on third-party banking aggregators, subscription services, or intrusive ads.

[Launch Web App](https://aus01.web.app) · [Download Android APK](https://github.com/shareef01/ausgegeben/releases/latest)

---

## Screenshots

### Web (PWA)

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/web/web-record-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/web/web-record-light.png">
    <img src="docs/screenshots/web/web-record-light.png" alt="Ausgegeben transaction record in web app" width="49%">
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/web/web-insights-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/web/web-insights-light.png">
    <img src="docs/screenshots/web/web-insights-light.png" alt="Ausgegeben spending insights in web app" width="49%">
  </picture>
</p>

### Android

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/android/record-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/android/record-light.png">
    <img src="docs/screenshots/android/record-light.png" alt="Ausgegeben transaction record on Android" width="32%">
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/android/insights-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/android/insights-light.png">
    <img src="docs/screenshots/android/insights-light.png" alt="Ausgegeben spending insights on Android" width="32%">
  </picture>
</p>

*Screenshots are generated automatically from clean demo accounts using local Firebase emulators. The web shots are taken at 1600×1000, where the record page switches to its three-column desktop layout.*

---

## Features

- **Fast Transaction Logging:** Log expenses, income, and account transfers in seconds with custom categories and notes.
- **Category Budgets & Trends:** Set monthly spending targets per category, track spending velocity against month progress, and view cash flow breakdowns.
- **Recurring Transactions:** Automate periodic expenses and bills with deterministic scheduling that prevents duplicate charges even after network dropouts.
- **Offline-First Resilience:** Transactions queue locally and sync to Cloud Firestore when the connection returns. On the web, the queue lives in the open tab by default. Trusted-device offline storage keeps the queue across browser restarts.
- **Search & Filtering:** Instant client-side search by note, amount, date range, transaction type, or category.
- **Safe Backup & Restore:** Export and import versioned, integrity-checked JSON backups with automatic safety snapshots before destructive replace operations.
- **Privacy & Security:** Zero third-party ad networks, no analytics trackers, and strict Firebase security rules that enforce complete account isolation.
- **Localization & Themes** — English and German, four display currencies (EUR, USD, GBP, CHF), System mode, and nine explicit palettes including AMOLED.
- **Built for Every Screen Size:** On the web the layout adapts from a single column on phones to a three-column desktop view (summary, transactions, filters) that keeps the totals and filters in view while you scroll.
- **Android Reminders:** Configurable daily notification reminders powered by Android WorkManager.

---

## Tech Stack

| Layer | Technologies | Highlights |
|---|---|---|
| **Android Client** | Kotlin, Jetpack Compose, Material 3, Hilt, WorkManager, DataStore | Modern declarative UI, single-activity architecture, offline persistence, and signed release builds. |
| **Web Client** | React 19, TypeScript, Vite, Zustand | Responsive PWA from phone to wide desktop, custom accessible UI components, and fast cold-start performance. |
| **Backend & Sync** | Firebase Authentication, Cloud Firestore | Serverless Spark architecture; isolated per-user document trees secured by fine-grained Firestore security rules. |
| **Shared Contracts** | Cross-platform JSON test fixtures | Shared mathematical parity suites (`testdata/money-parity.json`, `testdata/financial-parity.json`, `testdata/budget-spend-parity.json`) verify identical parsing, rounding, aggregation, and budget progress across Kotlin and TypeScript. |
| **CI / CD** | GitHub Actions | Automated linting, unit tests, CSS token validation, Android compilation, and release packaging pinned by commit SHAs. Web-only and docs-only pull requests skip the Android build and emulator tests; every tagged release re-runs all of them. |

---

## How It Works

```text
┌─────────────────────────┐          ┌─────────────────────────┐
│     Android Client      │          │     React Web (PWA)     │
│ (Kotlin, Compose, Hilt) │          │  (TypeScript, Vite,     │
│                         │          │   Zustand)              │
└────────────┬────────────┘          └────────────┬────────────┘
             │                                    │
             │   Firestore SDK Offline Cache      │
             ▼                                    ▼
┌──────────────────────────────────────────────────────────────┐
│                    Cloud Firestore                           │
│  users/{uid}/expenses                                        │
│  users/{uid}/categories                                      │
│  users/{uid}/categoryBudgets                                 │
│  users/{uid}/recurringTransactions                           │
│  users/{uid}/recurringOccurrences                            │
│  users/{uid}/settings/preferences                            │
│  users/{uid}/restoreSnapshot                                 │
│  users/{uid}/meta/* (dedupe, restoreOperation, accountDeletion) │
└──────────────────────────────────────────────────────────────┘
```

1. **User Data Isolation:** Every authenticated user writes exclusively within `users/{uid}/*`. Firestore security rules reject any read or write attempted outside the caller's verified UID.
2. **Local Cache First:** Both clients can queue offline saves through the Firestore cache. Web Record marks rows with pending writes until the server acknowledges them, and PWA updates prompt before reloading so active restores, sign-out, account deletion, or unsaved drafts are never interrupted. Keep a memory-only browser tab open until pending writes sync.
3. **Idempotent Recurring Engine:** Recurring transaction instances are keyed by deterministic SHA-256 receipts derived from `templateId + "\n" + scheduledDate`. Even if network sync stutters or multiple tabs run simultaneously, an occurrence is materialized at most once.
4. **Disaster Recovery:** A full JSON export (schema v3) includes expenses, categories, category budgets, recurring templates/receipts, and preferences. During a replace restore, the client acquires a fenced `meta/restoreOperation` lease and creates a reversible pre-restore safety snapshot before applying records in budgeted batches.

---

## Live Demo & Download

- **Web Application:** [aus01.web.app](https://aus01.web.app) (Installable Progressive Web App)
- **Android Releases:** [GitHub Releases](https://github.com/shareef01/ausgegeben/releases) (Signed, installable APKs)

---

## Running Locally

### Prerequisites

- **Node.js:** 22+
- **JDK:** 21+ (matching modern Android Studio JBR)
- **Android Studio:** Ladybug or newer with Android SDK 37 (for Android development)

### Web App Setup

```bash
cd web
npm install

# Copy example environment configuration
cp .env.example .env.local

# Start the Vite development server
npm run dev
```

Run test suite and quality checks:
```bash
npm test              # Run unit tests (Vitest)
npm run lint          # TypeScript typecheck
npm run lint:css      # Validate CSS class token coverage
npm run build         # Production PWA build
```

Refresh the README web screenshots from seeded demo data (needs the Firebase emulators running):
```bash
node scripts/seed-demo-data.mjs
npx vite --mode emulator --port 5173      # in a second terminal
node scripts/capture-screenshots.mjs
```

### Android Setup

1. Open the project root in **Android Studio**.
2. Create an empty `app/google-services.json` or copy the CI placeholder:
   ```powershell
   Copy-Item app/google-services.ci.json app/google-services.json
   ```
3. Run the debug build and tests via Gradle:
   ```powershell
   .\gradlew.bat assembleProdDebug
   .\gradlew.bat testProdDebugUnitTest
   ```

*(See [ANDROID_STUDIO.md](ANDROID_STUDIO.md) and [FIREBASE_SETUP.md](FIREBASE_SETUP.md) for full emulator configuration details.)*

---

## Project Status

Ausgegeben is an active personal project designed for my daily personal use and featured on my software engineering portfolio. The codebase is maintained with strict test coverage, automated security regression gates, and reproducible builds.

---

The [UI/UX audit](docs/ui-ux-audit.md) records verified changes and outstanding device checks. The [design guide](docs/ui-ux-design-spec.md) documents the shared visual rules and how to reproduce the screenshots.

## Author

Created and maintained by **Shareef** ([@shareef01](https://github.com/shareef01)).

---

## License

This project is licensed under the MIT License — see the [LICENSE](LICENSE) file for details.
