# Ausgegeben

*German for "spent".*

Ausgegeben is a personal finance tracker I built for Android and the web. It started as a
quick way to log what I spend on my phone and see where the month went. It became a study in
financial correctness, offline resilience and distributed state. Recording an expense is one
tap. The interesting part was keeping the same records consistent across two independently
written clients, unreliable networks, recurring schedules and backup restores, without a
server of my own.

I use it daily. I wanted a fast, private, distraction-free tool for spending, monthly
budgets and recurring bills across my phone and laptop, without bank aggregators,
subscriptions or ads.

[Web app](https://aus01.web.app) · [Android releases](https://github.com/shareef01/ausgegeben/releases) · [Development guide](docs/development.md)

<p>
  <img src="docs/screenshots/web/web-record-light.png" alt="Record view on desktop web: monthly summary, budget, filters and the grouped transaction list" width="100%">
</p>
<p>
  <img src="docs/screenshots/android/record-light.png" alt="Record screen on Android" width="24%">
  <img src="docs/screenshots/android/insights-light.png" alt="Insights screen on Android" width="24%">
  <img src="docs/screenshots/web/mobile-add-dark.png" alt="Adding a transaction on mobile web" width="24%">
  <img src="docs/screenshots/web/mobile-insights-dark.png" alt="Insights on mobile web" width="24%">
</p>

<sub>Every screenshot is captured from the running apps against local Firebase emulators
seeded with a synthetic account (`web/scripts/seed-demo-data.mjs`). More in
[docs/screenshots](docs/screenshots).</sub>

---

## What it does

- Log expenses, income and transfers. Each one gets a category, a note and a date.
- **Record**: transactions grouped by day, with a month summary (net cash flow, earned,
  spent), a monthly budget bar, search, type/category/amount filters and sorting.
- **Insights**: spending by category, a cash-flow chart, a spending-pace projection,
  comparison with the same days last month, and the categories that moved most.
- Monthly category budgets with warning thresholds, plus an overall monthly limit.
- Recurring templates (rent, salary, subscriptions) that the app records when they come due.
- Versioned JSON backups with merge or full-replace restore, and CSV export.
- English and German, four display currencies, light/dark/AMOLED and several palettes.

Currency is a **display setting**. Amounts are stored as entered, and switching from EUR to
CHF changes the symbol and formatting, not the numbers. The app says so where you change it.

---

## Architecture

```mermaid
flowchart LR
  subgraph Android["Android · Kotlin, Compose, Hilt"]
    AUI[Compose screens] --> AVM[ViewModels]
    AVM --> AREPO[Repositories]
    AREPO --> ACACHE[(Firestore SDK<br/>persistent disk cache)]
    WM[WorkManager<br/>reminders] -.-> AREPO
  end
  subgraph Web["Web · React, TypeScript, Zustand"]
    WUI[Views] --> WVM[View-model hooks]
    WVM --> WREPO[Repositories]
    WREPO --> WCACHE[(Firestore SDK<br/>memory cache, or IndexedDB<br/>on a trusted device)]
    SW[Service worker<br/>update prompt] -.-> WUI
  end
  ACACHE <-->|sync| FS
  WCACHE <-->|sync| FS
  subgraph Firebase["Firebase (Spark plan)"]
    AUTH[Authentication<br/>email + verification]
    FS[(Cloud Firestore<br/>users/uid/…)]
    RULES{{Security rules<br/>ownership, schema,<br/>revisions, restore fencing}}
    RULES --- FS
  end
  FX[[testdata/*.json<br/>shared contract fixtures]] -.->|same cases| AVM
  FX -.->|same cases| WVM
```

There is no application server. Each client talks to Firestore through the official SDK,
and Firestore's security rules are the only trusted layer. They enforce ownership, document
schemas, cent-granular amounts, monotonic revisions and the restore lease. All of a user's
data lives under `users/{uid}/` (expenses, categories, budgets, recurring templates and
receipts, preferences, restore journal and snapshot).

| Layer | Choice | Why |
|---|---|---|
| Android | Kotlin, Jetpack Compose, Material 3, Hilt, WorkManager, DataStore | Native UI, background reminders, and offline recording with a durable write queue. |
| Web | React 19, TypeScript, Vite, Zustand, vite-plugin-pwa | Fast on a laptop, installable, and no framework heavier than the problem. |
| Backend | Firebase Authentication + Cloud Firestore | Offline sync and per-user security without running a server. Spark (free) plan by design. |
| Contracts | JSON fixtures in `testdata/` run by both test suites | The two clients cannot share code, so they share test cases. |
| Diagnostics | A small Cloudflare Worker (`tools/error-endpoint`) | Opt-in crash reports with redaction, outside the Firebase quota. |

### Why two native clients instead of one cross-platform app

The project began as an Android app. I added the web client a few days later because I
wanted to review spending on a laptop. A shared codebase (React Native, Flutter, Kotlin
Multiplatform) would have removed duplicated logic. It would also have meant giving up either
Compose on the phone or a light, plain web app. I kept both native and paid for that in
discipline: shared fixtures, mirrored Firestore path registries, and a cross-platform design
token file (`design-tokens.json`) so the two clients feel like one product without forcing
web conventions onto Android or the reverse.

The history shows the stack settling. The first Android version kept its data in Room.
About three weeks in I removed Room and let Firestore's own offline cache be the only
store on the device. The same change added idempotency keys against double submission and
fixed several crashes (`fix: remove Room/SQLite, migrate to pure Firestore, fix crashes`).
One store per client, with the SDK owning sync, is the model everything since builds on.

---

## Engineering challenges

### 1. Money that adds up the same everywhere

**Problem.** `0.1 + 0.2 !== 0.3` in both JavaScript and Kotlin. A total that is off by a cent
is a bug in a finance app, and two clients summing the same rows in slightly different
ways show two different totals for one month.

**Decision.** Amounts are stored as decimal numbers, because that is what both SDKs and older
backups already used. Every aggregation converts to integer minor units (cents) first, sums
integers and converts back once for display (`web/src/utils/money.ts`,
`CurrencyUtils.toMinorUnits`). The Firestore rules refuse any amount that is not a whole
number of cents, so non-cent values never get into the data.

**Verification.** `testdata/money-parity.json` pins parsing ("1.234,56" in German, "1,234.56"
in English, ambiguous input refused rather than guessed), rounding and formatting.
`financial-parity.json` pins totals, day groups, transfer exclusion and averages, and
`budget-spend-parity.json` pins budget progress across month, DST and midnight boundaries.
The same JSON files run through the production functions in Vitest and in JUnit, so the two
implementations cannot drift apart without a red build.

**Trade-off.** Storing integers directly would be cleaner. Migrating every stored document and
every historical backup was not worth it when the rules already guarantee cent precision at
the boundary.

### 2. Recurring transactions that never double-count

**Problem.** There is no server to run a scheduler. The clients have to materialise "rent,
monthly on the 1st" themselves. A phone and a laptop opening at the same moment, a retry after
a timeout, or a restore must not create the same rent payment twice.

**Decision.** Each occurrence has a deterministic identity: the SHA-256 of
`["recurring-v1", templateId, "2026-12-01"]` becomes the expense's document id, and an
immutable receipt `recurringOccurrences/{templateId}_{date}` records it. One Firestore
transaction reads the template, receipt and expense, then creates the expense and receipt and
advances the template's cursor. A second device doing the same work collides on the same
document id and loses.

**Verification.** `testdata/receipt-identity.json` checks that both platforms derive the same
ids. Emulator tests race two authenticated clients on the same occurrence and replay committed
writes after simulated timeouts. Calendar edge cases (31 January → 28/29 February → 31 March,
leap years, DST gaps) have their own unit suites.

**Trade-off.** Catch-up happens when an app opens or reconnects, at most 20 occurrences per
pass. It is not a background job, so a template does nothing while no client is open. These
are scheduled records in a ledger, not bank payments, and the app does not claim otherwise.

### 3. Offline first, without silent loss

**Problem.** Expenses get logged on the underground, on flights, in shops with no signal.
Losing one silently is worse than refusing to save it.

**Decision.** Writes go through the Firestore SDK's offline queue. Android keeps a persistent
disk cache. Web ledger reads and the active write queue default to memory. Trusted Device
enables IndexedDB persistence for the signed-in account in that browser profile. See
[Privacy and local data](docs/privacy.md) for tab drafts, recovery metadata and retained queues.
Rows with unacknowledged writes show a pending badge. Sign-out, account switching and PWA
updates check the pending-write queue first and warn instead of discarding it. An expense
submission journal makes a retried save idempotent: the same operation id always lands as
the same document.

**Conflict model, stated honestly.** An edit sends only the fields that changed, so two
devices can change the amount and the note of the same transaction and keep both. If both
change the same field, the later commit wins. The rules refuse a revision older than the
stored one, so an offline edit made before the newest change is refused as a whole, even if it
touches another field. New transactions, edits and deletions that the server refuses are listed
with a way to repeat or discard them, also when the refusal comes after a restart. A saved edit
that another device overwrote before this one could check it is listed too. Preferences are merged setting by setting; if two devices changed the
same one, the newer change wins.

**Verification.** Emulator tests cut the network with a TCP proxy mid-write and check that
exactly one remote document results. Playwright covers multiple tabs, account switching and
sign-out with queued writes. The Android recovery suite rebuilds the production
object graph against the emulators.

### 4. Restore turned out to be a concurrency problem

**Problem.** "Replace all data with this backup" looks like delete-then-insert. With two
devices online it is a distributed operation. Another client can write in the middle of it,
the browser can close halfway, and Firestore batches are capped in size.

**Decision.** A full replace is a journalled, fenced operation. Before it deletes anything the
client writes a safety snapshot of the current data (`restoreSnapshot/`, chunked and bounded
by the rules) and acquires a time-limited lease at `meta/restoreOperation`. Every batch updates
the journal in the same commit. While the lease is active the rules reject financial writes
from any client that does not hold it, so a stale writer cannot slip a row into a
half-restored account. An interrupted restore resumes or rolls back from the snapshot.
A recurring receipt marks a scheduled charge as already recorded, so history cannot generate
twice. Merge only adds receipts. Replace and rollback set them to those of the backup or
snapshot together with the templates' dates, so a charge the Replace removed is recorded again
when it falls after the backup.

**Verification.** Failure injection at each phase (preparing, applying, rolling back), lease
expiry, stale writers and concurrent second clients, in both the web emulator suite and the
Android recovery suite. Backups carry an integrity fingerprint. It catches corruption and
mismatched files. It is **not** a signature or encryption, and the export screen says the
file is unencrypted.

**Trade-off.** All of this runs in the client, which is the cost of staying on the free plan.
A server-side restore would be simpler. I chose the rules plus a lease, and documented the
residual risks in [docs/maintenance.md](docs/maintenance.md).

### 5. Two clients, one product

Android and web share a token file for colour, type scale, spacing and radii, then follow
their own platform conventions: Material navigation, predictive back and a bottom bar on
Android; a header nav, keyboard shortcuts and a three-column desktop layout on the web.
Numbers use tabular figures and the app language's separators, expenses and income are
colour-coded with an arrow so colour is never the only signal, and dates logged ahead of time
are marked "upcoming" and left out of "spent so far". The
[feature-parity matrix](docs/FEATURE_PARITY.md) tracks the intentional differences.

---

## Why Firebase

- **Offline sync done properly.** Writing my own sync engine would have become the whole
  project.
- **Security rules as the backend.** All authorisation is declarative and tested: the
  rule tests run against the emulator, covering cross-account isolation, schema, revisions and the
  restore fence.
- **Free to run.** The Spark plan means no billing, so the design keeps reads, writes and
  index fan-out inside the free quota (bounded snapshots, index exemptions on large fields).
- **Cost of that choice.** Recurring transactions, account deletion and restore are
  client-driven, and quota is shared across all accounts. App Check enforcement is off
  pending attestation verification for GitHub APK installs. See the [App Check rollout guide](FIREBASE_SETUP.md).

---

## Testing and quality

| Suite | What it proves |
|---|---|
| Web unit (Vitest) | Parsing, aggregation, budgets, recurrence, backup format, auth/session lifecycle |
| Android unit (JUnit + Robolectric) | The same contracts in Kotlin, ViewModels, repositories, backup and restore planning |
| Shared fixtures (`testdata/`) | Kotlin and TypeScript produce identical results for money, totals, budgets, receipts and snapshots |
| Firestore rules (emulator) | Ownership, schema, cent precision, revisions, restore fencing, account-deletion tombstone |
| Emulator integration | Repositories, restore failure injection, recurring races, offline cut-over |
| Android recovery (emulator) | Ambiguous outcomes, retries, sign-out with pending writes, receipt quarantine |
| Playwright e2e (Chromium) | Session lifecycle, cross-tab accounts, filters, budgets, recurring, responsive layouts |
| CI | Every action pinned by SHA, dependency review, signed-release verification and an emulator boot of the release APK before publishing |

See the [development guide](docs/development.md) for test commands and the
[Android recovery guide](docs/android-recovery-integration.md) for emulator coverage.

---

## Security and privacy

Firestore access is owner-scoped. Ordinary writes require a verified email, and
account deletion freezes ordinary writes before draining the account.

[Privacy and local data](docs/privacy.md) describes Web Trusted Device storage,
Android offline recovery, exports, deletion and optional diagnostics.
Use the [security policy](SECURITY.md) to report a vulnerability.

---

## Lessons and trade-offs

- **Shared tests beat shared code** when two clients are deliberately separate. Most of the
  cross-platform bugs I found were cases where the two clients disagreed, and each one now has
  a fixture.
- **Make the invariant unforgeable at the boundary.** Cent precision, revision order and the
  restore lease live in the security rules, so a buggy or old client cannot break them.
- **Determinism is cheaper than coordination.** Deterministic ids made recurring materialisation
  and retries safe without locks or a server.
- **Be honest in the UI.** Currency is display-only, backups are not encrypted, recurring is not
  a bank standing order. Each of these is stated where the user meets it.
- **What I would do differently:** store integer minor units from day one, and introduce the
  shared fixtures before the second client rather than after the first parity bug.

---

## Status and limitations

Actively used and maintained. Releases are tagged on GitHub; the web app is deployed to
Firebase Hosting.

- Recurring transactions materialise when a client opens, not on a server schedule.
- When two devices change the same field of a transaction, the later commit wins; there is no merge UI.
- A transaction belongs to the day it has in the time zone of the device that shows it. After
  travel, or with devices in different time zones, an entry made near midnight can move to the
  next or previous day or month. Its amount never changes. New recurring charges are recorded
  at midday so that they keep their date.
- Spending pace projects variable spending and adds fixed and scheduled commitments. When a
  manual payment and a recurring obligation could cover the same bill, the projection flags
  that uncertainty.
- Android All Time Insights uses at most the newest 5,000 transactions and labels capped
  results. All Time Record and Web Insights can show a provisional history preview. Use
  the Web full-history check when available to load a confirmed server snapshot within its
  supported size.
- The web app's offline queue lives in the open tab unless the device is trusted.
- App Check is not enforced (see above). The free plan's quota is shared across accounts.
- Screen-reader support is tested with automated checks and labelled controls; a full manual
  TalkBack and VoiceOver audit has not been done.

---

## Further reading

- [Development guide](docs/development.md): build, run, test, emulators, screenshots
- [Maintenance and release process](docs/maintenance.md)
- [Recurring transactions contract](docs/recurring-transactions.md)
- [Design system](docs/DESIGN_SYSTEM.md) and [feature parity](docs/FEATURE_PARITY.md)
- [Accessibility notes](docs/ACCESSIBILITY.md)
- [December 2026 release audit](docs/audits/2026-12-release-audit.md)
- [12 December production engineering audit](docs/audits/2026-12-12-production-engineering.md)
- [Firebase setup](FIREBASE_SETUP.md) · [Android Studio](ANDROID_STUDIO.md)

---

Built and maintained by Shareef ([@shareef01](https://github.com/shareef01)). MIT licensed, see [LICENSE](LICENSE).
