# Maintaining Ausgegeben

This document records constraints and operational details that are easy to miss when changing Ausgegeben. It complements the setup guides; it is not a substitute for verifying the real release artifact against the real backend.

## Architecture constraints

### Firebase billing and quota

Production remains on the Firebase Spark plan. Account deletion is a resumable,
rules-constrained client protocol; the web error
endpoint remains a Cloudflare Worker so telemetry does not add function invocations or
Firebase storage.

Firestore reads are limited, so full-collection maintenance scans use versioned one-time markers under `users/{uid}/meta/dedupe` and the all-time expense fetch has a short cache. Local writes invalidate that cache immediately.

#### Spark architecture invariants

These are release constraints, not suggestions. Re-check current official pricing
before adding a Firebase product because plan requirements can change.

| Capability | Current use | Spark invariant |
|---|---|---|
| Firebase Authentication | Email/password only | Keep base Auth. Do not enable phone/SMS. Authentication App Check requires an Identity Platform upgrade and its Spark DAU limits, so it needs an explicit product decision. |
| Cloud Firestore | One Standard database, client SDKs and Rules | Stay inside the daily free quotas (50,000 reads, 20,000 writes, 20,000 deletes; 1 GiB stored). Do not enable TTL, PITR, scheduled backups, restore/clone, or extra databases; those require billing. |
| Firebase Hosting | Static PWA | Stay inside Spark storage/transfer quotas. Do not migrate to App Hosting or add server-side rewrites that require a billed compute product. |
| Firebase App Check | Play Integrity on Android; reCAPTCHA Enterprise on web | App Check itself is no-cost subject to provider quotas. Roll out Firestore enforcement only after valid-request monitoring. Do not enable Authentication enforcement implicitly. |
| Cloud Storage for Firebase | Not used | Must remain unused: since February 2026, Storage requires Blaze even for existing buckets. The transitive `@firebase/storage` package inside the umbrella web SDK is not evidence of runtime use; importing/initializing Storage is forbidden. |
| Cloud Functions / Extensions / scheduled jobs | Not used | Do not add them. They introduce billed Google Cloud resources or require Blaze. Keep account deletion client-driven and telemetry in the existing Worker. |
| Analytics / Crashlytics | Not used | Do not add financial values, notes, user identifiers, or record URLs to telemetry. Any new SDK needs a privacy and quota review. |
| Cloudflare Worker | Optional redacted error sink | Keep it on Workers Free, fail closed, and monitor the 100,000-request daily allowance. Uses Cloudflare Rate Limiting binding (`REPORT_LIMITER`) when bound on a custom domain, Cache API where active, and a bounded in-isolate fixed-window backstop on `*.workers.dev` where `caches.default` is a no-op. No KV/Durable Object dependency is required. |
| GitHub Actions / Releases | CI and signed APK distribution | GitHub is outside Firebase billing. Keep actions SHA-pinned, release secrets scoped to the release job, and Android distribution GitHub-only. |

The web `firebase` package contains optional product modules transitively; only
actual imports and initialization determine which Firebase services are used. A
future change adding `getStorage`, Functions SDKs, phone-auth APIs, a `functions/`
deployment target, TTL policies, or managed backup configuration must be rejected
until the Spark constraint is deliberately changed.

### App Check

Both clients initialize App Check. Contrary to an earlier repository assumption,
Play Integrity supports apps distributed exclusively outside Google Play. For the
GitHub APK, configure `PLAY_RECOGNIZED` and `LICENSED` as not required and require
Device integrity; the release certificate SHA-256 must be registered. Play Console
is currently needed to link the Play Integrity API to the Firebase project, but the
APK must not be published through Google Play. See `FIREBASE_SETUP.md` for the
monitor-first Firestore enforcement sequence.

Firestore authentication, per-user ownership checks, and field validation remain
the security boundary. App Check is an abuse-control layer, not authorization.
Authentication enforcement stays off unless Identity Platform's Spark DAU limit is
explicitly accepted.

The web client still requires a reCAPTCHA Enterprise site key in production. An unenforced App Check token request can log a harmless 403; that is not an authorization failure from Firestore.

### App Check provider quotas and token TTL

To maintain operation strictly within free tiers without introducing billing accounts or unexpected service degradation, monitor provider-specific limits:

- **Play Integrity Standard API (Android):**
  Provides approximately 10,000 requests/day per app across all installs without billing. Because the APK is distributed outside Google Play, each attested client requests verdicts directly via the Standard API.
- **reCAPTCHA Enterprise (Web):**
  Includes 10,000 assessments per month at no cost under the free tier.
- **Token TTL and Assessment Frequency:**
  The default App Check token TTL is 1 hour (`3600s`). The Firebase SDK automatically caches and refreshes tokens before expiration.
  - Decreasing TTL increases verification freshness but multiplies provider assessment volume, risking daily/monthly quota exhaustion.
  - Increasing TTL saves quota but extends the window during which a compromised or revoked environment can continue issuing requests.
  - Maintain the default 1-hour token TTL unless production metrics demonstrate a compelling operational requirement.

### Android distribution

Android releases are published through GitHub Releases, not Google Play. Pushing a semantic version tag such as `v2.0.5` starts `.github/workflows/release.yml`. The workflow derives `versionCode` from the tag (`v1.2.3` becomes `10203`), rejects it unless it exceeds the code inside every previously published APK, runs the test gates, signs the APK, verifies package/version/certificate metadata, launches the signed release on an emulator, creates `SHA256SUMS` and GitHub build provenance, and publishes both files.

The tag is resolved once, at the start, to the commit it points at (`scripts/release-resolve-tag.sh`). The tag must name a commit on `main`, and every gate and the signing job check out that exact commit. If the tag is moved or deleted while the run is in progress, the release stops: the signing job checks the remote tag before it restores signing material and again just before publishing (`scripts/release-verify-remote-tag.sh`). To release a different commit, push a new tag rather than moving an existing one. The versionCode guard stops the release if the list of published releases can't be read (`scripts/release-require-newer-version-code.sh`). If that happens, re-run the release. `scripts/test-release-guards.sh` covers these scripts in CI.

`.github/release-cert.sha256` pins the public release certificate. Its current fingerprint is:

```text
24539f14a0e1462546df65bf8edaaeedadbed7cf7bb9b4c258c5463d9aed77ee
```

Local signing material on the maintainer workstation uses a throwaway `CN=Test` certificate. It is useful for R8 and packaging coverage only. A local APK cannot update a published install and must not be distributed. A plain local `assembleProdRelease` also defaults to `versionCode` 1 unless the version properties are supplied.

## Data compatibility and integrity

### Legacy Firestore documents

Security rules tolerate legacy fields but current clients do not write them:

- Expenses may contain `cloudId`, `categoryCloudId`, `receiptImagePath`, and `deleted`.
- Categories may contain `cloudId` and `deleted`.
- `updatedAt` may be either a number or a Firestore `Timestamp` on both document types.

These fields remain type- and size-bounded. Firestore evaluates `hasOnly()` against the merged document, so removing legacy keys from the allowlist would make old rows permanently unwritable. Some historical expense documents have no core fields; clients treat them as inert rather than deleting them automatically.

### Financial and category invariants

- Soft-deleted expenses are excluded from totals but remain references while they can be restored.
- At start-up both clients clear transactions deleted in the app (PRIV-001): amount 0.01, empty note, date 2000-01-01, no legacy fields. These are the smallest values the rules accept, so older clients can still read, snapshot and roll back the row. `deleteFence` marks a row as still to be cleared and is removed with the content, so an idle start costs one read. Rows with `deleted: true` but no `deleteFence` come from the legacy backend and are never rewritten. A failed Replace that is rolled back restores a row without its fence; if it had not been cleared before, its content stays.
- Firestore refuses a write whose rules need more than 1,000 expressions. Rolling a failed Replace back over a deleted expense comes closest, and a refusal there leaves the account half restored. `web/emulator/rollbackRulesBudget.test.ts` keeps a margin of ten conditions; if it fails, make the new rule cheaper, for example by testing first what is false for most writes.
- The rules refuse writing an amount, note or date into a row that stays deleted, so an edit queued on another device cannot bring the content back. Such an edit is reported as refused there. Restoring from a backup removes the `deleted` flag and still works.
- Modern idempotent expense creation uses the lowercase SHA-256 digest of the exact UTF-8 idempotency key as the document ID and creates it transactionally. The legacy field query must remain first so upgrades find older random-ID rows.
- Before a new-expense write, Android persists an opaque pending `operationId` and timestamp in DataStore; web stores the same opaque pair in IndexedDB (never amounts, notes, or payload fingerprints). `Reconcile` inspects the server for whether the deterministic document exists and clears the entry once resolved; it never auto-resubmits financial payloads. The acknowledged generation is cleared conditionally so a concurrent newer submission is not erased.
- Category type changes use `migrationState: migrating` plus `pendingTransactionType`, and Firestore rules forbid setting `migrationState` and `deletionState` on the same category at the same time (AUS-A05). While a migration is staged, rules accept new or edited linked expenses only with the pending type (AUS-101), so a stale client on another device cannot add an old-type row after the migration has re-scanned the category. Rules also reject direct category type flips and permit finalization only to the staged target. Rules cannot scan a collection, so finalization still trusts the migrating client's re-scan; a client that bypasses the app can finalize with old-type rows left behind, which affects only that owner's own data. Both clients resume staged migrations during seeding using server reads; Android serializes staging/finalization in Firestore transactions.
- Category deletion and deduplication first set `deletionState: deleting`. Rules then reject new references and reject concurrent type migrations. A transient or unknown reassignment failure preserves and reopens the source category (`NonCancellable` on Android); a confirmed rules rejection may retry individual documents. Any surviving reference prevents deletion.
- Merging duplicate categories keeps the one that recurring items use, since a category with recurring items cannot be deleted. A group where recurring items use more than one duplicate is left alone, and the manual action names it; the other groups are merged and the one-time marker is written (DATA-001). The kept category takes over the duplicate's budget when it has none of its own (DATA-002). Deleting a category still deletes its budget.
- A category edit, reorder or type change writes the larger of this device's clock and the stored `updatedAt`, because the rules refuse a lower one and another device's clock may run ahead (SYNC-003).
- The rules refuse an `updatedAt` more than five minutes ahead of the server. When saving a transaction is refused, the form compares the clock with the issue time of a new ID token and says so if the device runs ahead (SYNC-004). Other screens still show their general message.
- During `APPLYING`, `ROLLING_BACK`, and `VERIFYING`, a live `meta/restoreOperation` lease fences ordinary financial writes. The client must advance the journal atomically with each mutation batch. An expired lease can be taken over. Once capture checkpoints its metadata and cursor, ordinary financial writes stay paused across expiry until the capture is cancelled or the recovery finishes. The terminal journal persists as the offline-delete generation. Account deletion removes it under the permanent deletion marker. A terminal operation can clean up its snapshot.
- Both clients pack `restoreSnapshot` documents to a 900 KiB payload budget and at most 300 records per chunk. The existing `chunk_0..99` and `receipt_chunk_0..99` caps hold up to 30,000 expenses or receipts when their sizes permit. Snapshot metadata still uses one document. If preflight cannot fit the snapshot, Replace stops before changing the ledger. Large snapshot arrays and maps have single-field index exemptions.
- A large Replace, rollback or account deletion can need more than one Spark quota day. Keep the source backup and recovery snapshot until the final state is verified. For measured listener results, quota accounting, release checks and open operational limits, see the [12 December production engineering audit](audits/2026-12-12-production-engineering.md).
- Backup import (both clients) refuses a file before any write when an expense references a category the file does not contain (the Uncategorized sentinel `0` included), when `preferences.currency` is not EUR, USD, GBP or CHF, or when an optional preference or category `updatedAt` has the wrong type. Restore stamps categories no later than now and preferences at most four minutes ahead, inside the rules' five-minute clock window. Unknown fields inside records are ignored, not written.
- A restore re-stamps each expense `updatedAt` with the clock, but the rules refuse an expense revision older than the stored row while `validUpdatedAt` accepts a stored revision up to five minutes ahead of this device's clock (a device whose clock ran fast writes one). The expense batch is therefore the one part of a restore the file cannot predict, and a refusal aborts the restore after the categories have landed. Every expense batch — merge restore, journalled replace upsert and rollback, in both clients — is committed once as before; only if the rules refuse it are that batch's stored revisions read back from the server (30-id pages) and the batch retried once with just the offending rows stepped over their stored value. A revision the retry cannot safely step past — anything above `now + 295 s`, a five-second margin under the rules' window — fails with `EXPENSE_REVISION_UNWRITABLE` rather than a bare `PERMISSION_DENIED`; that is a conservative refusal, not proof that no legal write exists. The replace and rollback batch retries carry their restore-operation/lease update, so a retry can never commit expenses without their journal progress. See `web/src/services/restoreExpenseBatch.ts` and `BackupRestoreRepository.commitRestoredExpenses`.
- A transaction stores an instant (`dateMillis`) and no date or time zone, and both clients group it by the zone of the device (FIN-003). Storing the date as well needs a new field and **two releases**: the rules and all versions up to 2.5.0 refuse a transaction with an unknown field, and in those versions one such row makes every Replace fail (`SNAPSHOT_UNSUPPORTED_EXPENSE`). The first release has to accept and keep the field in the rules, snapshots, Replace, rollback and backups; only a later one may write it, once no older version is in use.
- An edit sends only the changed fields plus `updatedAt`, so concurrent edits of different fields of one transaction both stay when each revision is accepted. Within one field the later commit wins. Rules require a positive `updatedAt` on every expense and category update (no omitted-`updatedAt` bypass, AUS-A03) and order revisions with `>=`, so a delayed older revision is refused while two writes with an equal `updatedAt` both land and the later commit wins. A refused edit is refused as a whole; it is not merged field by field.
- `updatedAt` is an ordering check, **not** a compare-and-swap precondition: the rules compare the incoming revision with the stored one at commit time and apply the write if it is newer or equal, without asserting that nothing changed in between. The AUD-006 restore retry is therefore not a CAS either — it can overwrite an edit another device committed between its server read and its retry (same documented last-writer-wins model), and it fails closed only when that edit's revision lands *above* the revision the retry writes. `web/emulator/restoreConcurrency.test.ts` pins all three orderings with a second authenticated client.
- Cross-platform aggregation parity is pinned by `testdata/financial-parity.json`, consumed by `web/src/utils/financialParity.test.ts` and `app/.../util/FinancialParityTest.kt` through the production functions on both sides (totals, category totals, day totals, all-time averages, budget progress/allocation, period comparison, spending pace, month ranges, CSV cell amounts, JSON backup amounts). Expected values were derived from these rules, not captured from either client.
- A day whose only rows are transfers produces no day-totals entry on either client: transfers contribute to neither daily total, so neither emits an empty `{income: 0, expense: 0}` bucket. The day header still shows the date for its rows on both platforms.
- The AUD-006 reconciliation is single-shot and bounded on purpose: a stored revision inside the last five seconds of the rules' window is refused with `EXPENSE_REVISION_UNWRITABLE` until it ages out (conservative: a write may still be legal there, but only at the mercy of the device clock), and a concurrent write that lands *above* the revision the retry is about to write fails the batch rather than looping, while one at or below it is overwritten — the retry is an upsert, not a compare-and-swap. Nothing about it changes restore semantics — a restore still overwrites a newer concurrent edit (last-writer-wins), and a row deleted between the lookup and the retry is recreated, because a merge restore is an upsert by contract.
- Preference writes are read/write Firestore transactions on both clients. Rules require `updatedAt` to increase strictly and reject clocks more than five minutes ahead; equal timestamps are first-writer-wins. Local edits use `max(wallClock, previous + 1)`, so clock rollback cannot generate a stale local revision.
- Each client keeps the preferences document as it last saw it and merges by setting (`mergePreferences`, SYNC-005): a setting only one side changed keeps that change, and if both changed it the newer document wins. Reminder hour and minute count as one setting. What was sent is kept until its outcome is known (`settleBase`), so switching a setting back after a lost answer still counts as a change. Web keeps that copy for the session, Android stores it sealed on the device. Without a copy (first sync, or the first one after the update) the newer document wins as a whole. Clients before this change still send every setting.
- Web sign-out broadcasts cache termination to other open app tabs and retries IndexedDB clearing; Android propagates `clearPersistence` failure. Neither client reports a local-cache failure as a failed cloud/Auth deletion. The UI instead warns that local financial data may remain and directs the user to close tabs/clear site data or clear Android app storage. Firebase cache deletion is not a secure-overwrite guarantee.
- `app/google-services.ci.json` targets a deliberately nonexistent project and contains no credentials with backend access. Fork CI copies it when secrets are unavailable so R8 and device instrumentation still run. Skipped required jobs make the combined status fail, and release tags rerun instrumentation for the exact tagged SHA.
- Account deletion reauthenticates and force-refreshes the ID token. Rules require a five-minute `auth_time` before accepting `meta/accountDeletion`; the permanent marker freezes writes across clients. Android and web use server-only reads, delete all known collections in unbounded 400-document pages, verify empty, and only then delete Auth. An interrupted or quota-limited attempt resumes after reauthentication; clients cannot clear the marker.
- `sumMonthExpenses` needs composite indexes that include the aggregated `amount` field. Keep both `(transactionType, dateMillis, amount)` and `(transactionType, deleted, dateMillis, amount)` in `firestore.indexes.json`.
- The actual-budget alert sums the current month through the start of tomorrow and excludes the saved row before adding its new amount once. Scheduled transactions still contribute to upcoming and anticipated totals.
- Active-month spending pace rounds `(actual − fixed) × days in month / elapsed days` once at the final cent, then adds fixed spending and scheduled commitments. The daily average rounds independently for display. On the final day the projection includes actual spending and any remaining commitments. At the next local midnight the period displays exact actual spending. An actual overspend cannot show an on-track badge.
- Pace matches monthly and yearly obligations by category and cents. Rows first cover occurrences behind the template cursor, then overdue unrecorded and future bills. A current-month obligation at or ahead of the cursor contributes until covered, even after its due date. A skipped or deleted occurrence behind the cursor contributes no pending amount. A matching row can represent an early manual payment or a generated row whose cursor update is still arriving. The forecast labels estimated overdue bills and inferred matches. An unrelated expense of the same category and amount can still match. Generation and receipts do not depend on these estimates. The template's zone supplies the occurrence timestamp, which is tested against the device-local period. Daily and weekly expenses stay in variable spending. The shared `overdueBills`, `fixedCost` and `pendingBills` cases pin these rules.
- Android All Time Insights discloses its existing 5,000-row cap when exceeded and labels cached or pending results as provisional. An acknowledged query can clear the provisional label while the cap still applies. Android All Time Record uses a separate history source.
- Category budget cards expose **actual** (`spentToDate`, dated before local tomorrow), **upcoming** (`upcoming`, dated tomorrow or later in the month) and **anticipated** (their sum) spending (F-05). The approved warning rule is: actual over budget → red **Over budget**; actual within budget but anticipated over → amber **Projected to exceed budget**; both within → existing reached/warning/normal. `spent`, `percent`, `remaining` and `overspent` keep their historical anticipated values, so no stored or financial total changes; the projected card labels the overage "projected over". The Insights totals dock labels its current-month total **anticipated** with a spent/upcoming detail, and the spending-pace badge uses amber for a projection over while actual spend is still within budget (red only for an actual overspend). `testdata/budget-spend-parity.json` pins both clients across current/past/future months, local midnight, DST, recurring rows, transfers, threshold boundaries and empty budgets.
- Expense notes are searched only after records reach a client; no Firestore query filters or sorts on `note`. Its single-field index is therefore exempted to reduce index storage and write amplification. Do not remove that exemption without adding a real server-side note query and its tests.
- Android suspend operations returning `Result` use `runSuspendCatching`; ordinary `runCatching` must not swallow `CancellationException`.

### Display and UI contracts

- Money display and amount input both follow the selected app language (English: `1,234.56`, German: `1.234,56`). Currency only picks the symbol; it never changes how an amount is typed or parsed. `testdata/money-parity.json` pins the parse and prefill rules per language for both clients.
- The web `.btn` class deliberately has no padding. Call sites size buttons, and the 44 px coarse-pointer minimum belongs in the `(pointer: coarse)` touch-target rule in `pages.css`.
- Android numeric keypad keys are intentionally unfilled and unbordered.

## Production verification

Passing unit tests or compiling a debug build is not release evidence. Several past failures only appeared with R8, production indexes, legacy document shapes, or the deployed Firebase configuration.

Before an Android release:

1. Run Android unit tests, lint, and `assembleProdDebug`.
2. Run `assembleProdRelease` with real Firebase configuration and the intended version properties so R8 and resource shrinking execute.
3. Verify the APK certificate against `.github/release-cert.sha256`; signature validity alone does not prove the correct key was used.
4. Install and launch the signed CI artifact on an emulator or test device.
5. With a throwaway verified account, add an expense while a budget is set and check logcat for `budget check failed`. The emulator creates indexes on demand and cannot prove production aggregate indexes are serving.

Before or after a web deployment:

1. Keep all production values in the gitignored `web/.env.production`: Firebase API key, auth domain, project ID, app ID, App Check site key, and error-report URL.
2. Deploy Firestore rules/indexes before the clients:
   - `npm run check:rules -- <tag of the last release>` shows whether production still has the rules it should have. If not, find out why before replacing them.
   - `npm run deploy:rules`, then `npm run check:rules` with the release commit checked out. It must report a match. Copy the checksum into the release notes.
   - Then run `npm run deploy:hosting`.
3. Run `npm run smoke` separately when checking the existing deployment. It verifies the live site, security headers, bundle, Firebase key, App Check key, service worker, and error endpoint without signing in.
4. Exercise signed-in production behavior with a throwaway verified account after backend-sensitive changes.

`check:rules` only reads. It uses the `firebase login` of `deploy:rules` and reaches the live ruleset through modules inside `firebase-tools`, because the CLI has no command for it; a stand-in server tests this in CI. It does not compare indexes. Every release note, also for an Android-only release, should have the line `check:rules matches, sha256 …` in its publication checklist.

Do not deploy Firestore rules without their indexes. The local emulator serves undeclared indexes, and clients treat the budget projection as best-effort, so a missing production index can otherwise fail silently.

## Development and test environment

- Gradle runs on JDK 21 (`gradle/gradle-daemon-jvm.properties`), whatever `JAVA_HOME` says. The Firebase emulators need JDK 25 from `firebase-tools` 16 on, and use the `java` on `PATH`. The Android recovery suite needs both installed, with 25 on `PATH`. On Windows, Android Studio's bundled JBR may be broken even when its path exists; confirm with `java -version`. Known working alternatives are the Microsoft JDKs.
- If Gradle or the Firestore emulator reports `Unable to establish loopback connection`, use a short writable directory for both `java.io.tmpdir` and `jdk.net.unixdomain.tmpdir` through `JAVA_TOOL_OPTIONS`.
- Git Bash rewrites Android device paths unless `MSYS_NO_PATHCONV=1` is set. Do not pipe binary `adb exec-out` output through PowerShell redirection; capture on-device and pull it, or use the Node screenshot script.
- The Firestore emulator REST API returns 403 without `Authorization: Bearer owner`. A parsed response with no `documents` after that error is not an empty database.
- Firestore writes require a verified email. Emulator accounts must also be marked verified.
- Web emulator mode is `npm run dev -- --mode emulator`. Android debug builds use emulators when `debug.ausgegeben.fb_emulators` is set to `1` before the app starts; on Android 17+ they also need the debug-only `ACCESS_LOCAL_NETWORK` permission granted (see `docs/development.md`).
- Pin `ANDROID_SERIAL` to an AVD before any `connected*` task. Gradle otherwise runs against every attached device and may uninstall an existing app to resolve a signature conflict.
- Screenshot automation must use an AVD and the seeded demo account. Never capture a personal device containing real financial data.
- Compose instrumentation requires an unlocked display. A device behind secure keyguard can report `No compose hierarchies found` even when the app itself launches.
- Keep `kotlinx-coroutines-test` in `debugImplementation`. Android instrumentation uses separate app and test APKs; packaging the service provider only in the test APK causes a `ServiceLoader` failure before Compose assertions run.

## Known limitations

- An old released client still uses query-then-random-ID creation and can race a current client during the legacy lookup window. Current-to-current keyed creation is protected by document identity.
- A category can remain marked `deleting` if the process terminates mid-operation. Retrying deletion resumes the operation.
- Firestore data deletion and Firebase Auth deletion are not globally atomic. The persistent tombstone makes the Spark-compatible operation resumable and freezes clients; Auth is deleted only after every known collection is verified empty. The tombstone intentionally remains to block already-issued tokens. Because there is no Admin backend, deletion covers the schema explicitly allowed by rules rather than dynamically discovering arbitrary subcollections.
- Web account cleanup runs every local step independently (`web/src/services/localCleanup.ts`): the Firestore IndexedDB cache, the submission journal (account deletion only: it can hold a refused transaction that exists nowhere else), residual Auth keys, the persistence flags, and — only for account deletion — the per-account onboarding marker. A failed step no longer skips the rest. A small localStorage marker (`ausgegeben-local-cleanup-pending-v1`) stores only uid, mode and timestamp and is retried on a later launch when no account is signed in; it is not a credential and is not account data. IndexedDB deletion is not a secure-overwrite guarantee: a blocked database or another open tab can leave cached data until the retry or a manual site-data clear, and the UI reports incomplete cleanup instead of success. Retries never clear the shared cache while an account is signed in.
- Android Record filters (search, type, category ids, amount bounds, sort, list period) are saved in the Activity `SavedStateHandle` under a stored owner uid and restored after process death; invalid/foreign values fall back to defaults. The transaction editor draft, its dirty baseline and the edited row's original values are saved the same way, and an open add/edit overlay is restored through a saveable stack. Saved state is cleared on reset, successful save and session end; `_isSaving` is never restored, so a restored draft cannot auto-submit. The Compose restoration itself is covered by the Activity recreation instrumentation test and JVM view-model tests, not by a rotation UI test.
- The web production environment file is local, gitignored operational state. It must be backed up securely outside the repository or reconstructed from Firebase and App Check settings.
- CSV is an interchange/report export, not disaster recovery: it omits preferences,
  categories and their stable IDs, budgets, migration metadata, and deletion state.
  Safe versioned JSON backup export and restore is implemented across Android and
  the web using the `ausgegeben-backup` format. The current schema is **version 3**
  (`BackupFormat.CURRENT_SCHEMA_VERSION` / `CURRENT_BACKUP_SCHEMA_VERSION`); versions 1 and 2
  remain readable, and exports carry the version they were written with. Fields were added
  per version: v2 added `categoryBudgets`, v3 added `recurring`. Validated by
  `app/.../util/BackupFormat.kt` and `web/src/services/backupFormat.ts`, described in
  `docs/local-backup-plan.md`, and pinned by `test-fixtures/` and `testdata/money-parity.json`.
- Data lives only under `users/{userId}`. `app/.../data/FirestorePaths.kt` and
  `web/src/repositories/firestorePaths.ts` are the single source of truth; both are
  mirrored, and `FirestorePathsTest` / `firestorePaths.test.ts` fail if a path constant is
  added without classifying it as deletable or intentionally retained. Current contents:
  - subcollections `categories`, `expenses`, `categoryBudgets`, `recurringTransactions`,
    `recurringOccurrences`, `restoreSnapshot` — all wiped by account deletion;
  - documents `settings/preferences`, `meta/dedupe`, `meta/restoreOperation`, `meta/mergeProgress` — wiped by
    account deletion;
  - document `meta/accountDeletion` — the permanent write-freeze tombstone, intentionally
    never deleted by a client (see the deletion protocol above).
  There is no user profile document at `users/{userId}` itself: the rules deny `read`/`write`
  there outright.
- Backups do not replace `restoreSnapshot`: the safety snapshot written by a replace restore
  is an internal recovery journal, is deleted when an operation completes, and is never part
  of an export.
- A merge restore keeps the account's currency and monthly budget when the account already has transactions; the dialog asks when the file is in another currency (FIN-002). Amounts are never converted, so either answer relabels one side. An account without transactions takes the file's settings. The merge's `operationId` ends in `:new` when it started in such an account, so a retry after an interruption still knows. Language and theme come from the file in every case.
- A replace restore from a v3 file sets the recurring occurrence receipts to those in the file, and a rollback sets them to the safety snapshot's. The rules allow deleting `recurringOccurrences` only to the live lease holder in `APPLYING` or `ROLLING_BACK`, in a batch that renews the journal (or during account deletion). This has to happen together with moving the templates' dates back: a receipt newer than the file would make catch-up skip a charge the replace has removed. A merge never deletes receipts. Deploy these rules before the clients: against the older rules a newer client's replace is refused at this step whenever there are receipts to delete, and has to be rolled back.
- A recurring occurrence receipt can be created on its own (AUS-203). The rules check a
  receipt's owner, shape and canonical identity, but not that the same write creates its
  expense and advances the template. A client that bypasses the app can therefore write a
  receipt that makes the app skip that occurrence. This is accepted, not fixed: the owner
  can already skip an occurrence directly (the template rules allow `nextIndex`/`nextDate`
  updates, which is how the app's skip action works), so the receipt grants nothing new
  and affects only the owner's own data. Tightening the receipt rule would also have to
  keep receipt-only restores working for older clients and for templates a replace removed.
- Category reordering writes only the rows whose position changed (AUS-AUD-014). Two
  devices moving overlapping rows at the same moment can leave two categories on the same
  position until the next move in that type renumbers it. Writing the whole type on every
  move would avoid that, but one legacy category the rules refuse would then block every
  reorder in its type instead of only moves that touch it.
- Preferences imported by an older interrupted replace restore can come back after a
  rollback (follow-up to AUS-103). Since 2.1.18 both clients roll preferences back in the
  same commit as the restore journal, and delete the cloud preference document when the
  snapshot recorded none. A device that already cached the imported values during an
  older failed restore, before that fix, can still upload them through ordinary
  preference sync. Only the settings document is affected (theme, language, currency,
  monthly budget, reminder time, Insights period, onboarding flag), never transactions,
  categories or category budgets. Telling those values apart from a genuine edit
  would need per-device provenance the old clients never recorded, so this is accepted.
- Currency switching updates visual display formatting across all records; historical numerical amounts are preserved intact without automatic conversion.
- Concurrent delete and update safety: Both Android and web employ atomic update semantics (`updateDoc` on Web, `DocumentReference.update` on Android)
  and batch updates for category reordering, preventing deleted expenses and categories from being resurrected by concurrent writes.
- Android does not currently query GitHub for updates. Users discover updates on the
  repository Releases page. A future opt-in checker should query only the latest
  stable release, cache success for at least 24 hours, fail silently on network/API
  errors, compare the embedded versionCode, and open (never install) the HTTPS release
  page. This is useful but not a security substitute for checksum/provenance checks.

## Useful commands

```bash
# Web
cd web
npm test
npm run lint
npm run lint:css
npm run build
npm run test:rules
npm run test:emulator
npm run smoke

# Android, from the repository root
./gradlew testProdDebugUnitTest lintProdDebug assembleProdDebug
./gradlew connectedProdDebugAndroidTest
./gradlew assembleProdRelease
```
