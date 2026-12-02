# Ausgegeben Remediation Plan

This plan records the prioritized remediation work executed on branch `audit/autonomous-engineering-mission` (branched from `024577bdb53262eacd01253fe5588c50b94f94e0`), grouped by severity and commit boundaries, along with rollout dependencies and explicitly deferred operational items.

---

## Priority 0 (Critical) — Completed

| Item | Root Cause | Fix Implemented | Commit |
|---|---|---|---|
| **AUS-A13: Worker rate limiting on `*.workers.dev`** | `REPORT_LIMITER` is unbound on Workers Free and `caches.default` is a silent no-op on `*.workers.dev`, allowing unthrottled floods to trigger RSA verification. | Added pre-auth per-IP rate limiting before JWKS/RSA verify, bounded in-isolate fixed-window backstop, `CryptoKey` caching per `kid`, strict payload schema checks, and expanded Worker + Web redaction (`users/<uid>`, `AIza...`, query/hash, Unicode line separators). | `d4199e45` |
| **AUS-A04: Android account deletion local erasure race** | Deleting Firebase Auth invalidated the Compose scope running local cleanup, allowing DataStore & Firestore disk cache to survive account deletion. | Launched deletion on `AuthViewModel.viewModelScope`, wrapped `clearAccountLocalState()` in `withContext(NonCancellable)`, and made every cleanup step (reminders, recurring issues, DataStore, Firestore cache) independent so one failure cannot skip the rest. | `13d94dbf` |

---

## Priority 1 (High) — Completed

| Item | Root Cause | Fix Implemented | Commit |
|---|---|---|---|
| **AUS-A01: Restore concurrency & fencing** | Active `meta/restoreOperation` lease did not block concurrent writes from other clients or fence `PREPARING`/`ROLLING_BACK` & snapshot deletes. | Enforced `activeRestoreLease`, `mutatedWithActiveRestoreFence`, and `allowWriteDuringRestore` across all financial collections in `firestore.rules`; updated Web & Android restore batches to co-update `meta/restoreOperation`. | `9e9fecb3` |
| **AUS-A02: Shared Spark quota & index amplification** | `restoreSnapshot` lacked server-side chunk/record caps and single-field index exemptions on large arrays/maps. | Enforced `chunk_0..99` & `receipt_chunk_0..99` (<=300 items/chunk, 30,000 max) in `firestore.rules`; added `fieldOverrides` in `firestore.indexes.json` disabling single-field indexes on snapshot arrays, `meta` maps, and `recurringTransactions.note`. | `9e9fecb3` |
| **AUS-A03: Expense & category revision enforcement** | Rules allowed omitted `updatedAt` updates and lacked monotonic revision checks on `categories`. | Removed `!('updatedAt' in ...)` bypass, enforced `updatedAt > 0`, and enforced monotonic `updatedAt` on `categories` while retaining legacy `Timestamp` compatibility. | `9e9fecb3` |
| **AUS-A05: Category migration vs deletion mutual exclusion** | Categories could enter `migrationState` and `deletionState` simultaneously; migration/rollback reads could serve stale cache. | Disallowed simultaneous `migrationState` + `deletionState` in `firestore.rules`; enforced `Source.SERVER`/`getDocsFromServer` pre-flight/rollback/migration reads and Android `NonCancellable` reopen. | `9e9fecb3` |
| **AUS-A06: Minor-unit financial precision & parity** | Thousands-grouped inputs truncated 1,000x on Web; residual raw float math remained in charts, budgets, and day totals across Web & Android. | Fixed `sanitizeAmountInput`, normalized non-finite/`-0` in `money.ts`, migrated all remaining Web & Android calculations to integer minor units, and pinned same-day `0.10 + 0.20 = 0.30` in `testdata/financial-parity.json`. | `00ec9469`, `13d94dbf` |
| **AUS-A08: CI/CD hardening & npm critical/high advisories** | JDK 17/21 mismatch, non-blocking `dependency_review`, missing release gates (`android-recovery-integration`, `browser-security`, `test:prod-env`), 27 live advisories in `web/` (2 critical, 16 high) & 3 high in `tools/error-endpoint/`. | Aligned CI/release to JDK 21 & Node 22, enforced `fail-on-severity: high`, wired all missing gates + `ausgegeben01` config assertion + `persist-credentials: false` + timeouts, and patched all critical/high npm advisories via non-breaking overrides. | `4d43c2e0` |
| **AUS-A09: Cross-tab auth invalidation & session isolation** | Background web tabs could miss sign-out/delete broadcasts; residual auth storage cleanup was unscoped; recurring issues lingered after sign-out. | Persisted `SESSION_INVALIDATED_KEY` in `localStorage` with `storage`/`visibilitychange`/`pageshow`/`focus` listeners, scoped `clearResidualAuthStorage(endingUid)`, cleared recurring issues on sign-out/delete, guarded Trusted Device & sign-out pending writes. | `00ec9469` |
| **AUS-A14: Android transport, backup, signing & credential hygiene** | Missing cleartext prohibition, missing root backup exclusion, debug builds using release keystore, retained in-memory passwords, and debug-level logs in release. | Added `network_security_config.xml`, `usesCleartextTraffic="false"`, `<exclude domain="root" path="." />`, removed release signing from `debug`, cleared passwords/emails in `AuthViewModel`, gated exception logging on `BuildConfig.DEBUG`, stripped `Log.v/d/i` via ProGuard. | `13d94dbf` |

---

## Priority 2 (Medium) — Completed

| Item | Fix Implemented | Commit |
|---|---|---|
| **AUS-A07: PWA cache & update safety** | Scoped `immutable` cache headers to `/assets/**` only; switched `VitePWA` to `registerType: 'prompt'`; guarded reloads via `beginCriticalOperation()`; cut Workbox precache from 51 to 43 entries. | `00ec9469` |
| **AUS-A10: WCAG 2.2 AA & UI reliability** | Added `<main>` landmarks, `aria-describedby` error links, touched-gated validation in `CategoryBudgets`, pending-sync row badge, `React.memo(ActionRow)`, `deletingCategory` guard, date/note input bounds. | `00ec9469` |
| **AUS-A11 & N-02: Restore limits, rollback & thread safety** | Adjusted `RestoreBatches` reserved access (`6`, `MAX_BUDGET_CHECKS=14`, `MAX_CATEGORIES=7`), allowed fenced `ROLLING_BACK` deletion of post-snapshot `recurringOccurrences`, selectively stripped `idempotencyKey` on diverging retry, coerced legacy numeric `categoryId`, hardened `RecurringRepository` with `ConcurrentHashMap` + malformed-doc isolation. | `9e9fecb3` |
| **N-03 – N-06: Android lifecycle, ANR & resilience** | Moved `SettingsBackup` parsing to `Dispatchers.IO` with `CancellationException` rethrow; fixed `ConnectivityObserver` `remember(context)` & active network check; keyed `categoryViewModel` to `accountOwner`; fixed `onNewIntent` & `FLAG_ACTIVITY_SINGLE_TOP`; added `PrefsCrypto` lazy Keystore retry, `PreferenceManager` currency allowlist, `PreferencesCloudSync` cache guard. | `13d94dbf` |

---

## Priority 3 (Low) — Completed

| Item | Fix Implemented | Commit |
|---|---|---|
| **N-07 – N-09: Android polish & lint cleanup** | `@AndroidEntryPoint` + safe catch on `BootReceiver`, max 3 retries on `DailyReminderWorker`, safe `Currency.getInstance`, `DateUtils` future-timestamp fix, `CategoryBudget` `limit <= 0` guard, reduced-motion & radio/touch-target accessibility, eliminated 4 Android Lint warnings (51 → 49). | `13d94dbf` |
| **N-10: Analytics & record sort hot-loop optimization** | Accumulated minor units natively in `computeDayTotals` (27.5% faster 10k analytics pipeline) and skipped `toMinorUnits` on date sorts in `filterRecordExpenses`; added deterministic 100/1k/10k/30k benchmark regression suite (`performanceBenchmark.test.ts`). | Commit 6 |
| **AUS-A12: Documentation drift reconciliation** | Reconciled `README.md`, `FIREBASE_SETUP.md`, `ANDROID_STUDIO.md`, `docs/maintenance.md`, `docs/android-recovery-integration.md`, `docs/audit-remediation.md`, and `app/google-services.json.example`. | Commit 6 |

---

## Rollout Order & Operational Dependencies

1. **Client Release First (Web + Android):** Ship clients containing fenced restore co-updates (`AUS-A01`) and mandatory `updatedAt` category/expense writes (`AUS-A03`) before activating tightened restore-fencing rules in production.
2. **Firebase Rules & Indexes Together:** Deploy `firestore.rules` and `firestore.indexes.json` in one command (`firebase deploy --only firestore:rules,firestore:indexes`) so index overrides and composite aggregate indexes stay synchronized with rules.
3. **Cloudflare Worker Deployment:** Deploy `tools/error-endpoint` with configured `FIREBASE_PROJECT_NUMBER` / `FIREBASE_APP_IDS` and verify a real App Check error report. When moving off `*.workers.dev` to a custom domain, bind `REPORT_LIMITER` for global cross-PoP enforcement.
4. **Deferred Operational Decisions (Intentional):**
   - `ausgegeben.appCheckEnforced=false` in `gradle.properties` remains off until Firebase Console App Check valid-request monitoring succeeds across sideloaded Android APKs and Web clients.
   - 3 moderate dev-only npm advisories under `@opentelemetry/core <2.8.0` (`firebase-tools` → `@google-cloud/pubsub`) remain deferred until upstream `firebase-tools` updates `@google-cloud/pubsub`.
   - Server-side atomic account deletion, server-side category migration scans, and global cross-account Spark quota limits remain deferred unless the project explicitly opts out of the zero-cost Firebase Spark architecture.
