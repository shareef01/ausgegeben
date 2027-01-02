# Privacy and local data

Ausgegeben synchronizes your account details, transactions, categories, budgets, selected
preferences, recurring bills and their receipts with Firebase. The ledger, search and
Insights work inside the clients. Ausgegeben has no advertising or usage analytics integration.

## Web browser and installed PWA

- A standard sign-in lasts for the browser tab session. **Keep me signed in** can store
  Firebase sign-in credentials across browser restarts. It is separate from **Trusted Device**.
- With **Trusted Device** off, the Firestore client normally keeps ledger reads and its
  active write queue in memory. An unfinished new-transaction form is stored in this tab's
  session storage for reload recovery. It is scoped to the signed-in account and expires on
  next access after 24 hours. Save, discard, sign-out or account deletion clears that
  account's form in affected open tabs. The durable submission journal holds operation IDs,
  account IDs and timestamps for reconciliation. In this mode it has no amounts or notes.
- With **Trusted Device** on, the browser can keep Firestore documents and pending writes
  in IndexedDB. An account-specific All Time cache also keeps loaded rows and scan checkpoints.
  Both can help offline. A different signed-in account gets its own view and must choose
  Trusted Device for itself. The submission journal also keeps the amount, date, category,
  note and type of a new, edited or deleted transaction until the server confirms the change.
  If the server refuses it, the entry stays until you save it again, discard it or delete the
  account, even if you turn Trusted Device off. Signing out is refused while one is listed. If the
  session ends another way, the entry stays in this browser profile for its owner.
- Turning Trusted Device off starts removal of derived All Time history. A previously
  trusted, open tab may still use the durable Firestore queue until it reconnects, flushes
  writes and finishes open editing or recovery work. It then reloads with the current
  setting. Blocked application cleanup can require closing peer tabs and retrying.
- The Firestore SDK cannot tell Ausgegeben whether every account's pending writes on this
  browser are finished. A retained-storage notice means cache removal could not be
  established. To recover dormant writes, reconnect and sign in to the account that made
  them in the **same browser profile**. Enable Trusted Device again and verify the changes
  synced. You may instead leave it off and keep the data for later recovery. Clearing site
  data discards any updates the server has yet to receive. A memory-only Firestore queue
  can also be lost if the tab closes before sync. Reload prompts and sign-out guards can
  detect only writes tracked by the running app.
- Browser storage can also retain device theme and accessibility choices, onboarding,
  synchronization and cleanup markers, and the static PWA shell. The service worker
  precaches public build assets and serves the shell for app navigation. Authenticated
  Firebase responses and generated exports are outside its cache routes.

## Android

Android uses Firebase Auth persistence and a durable Firestore cache for offline work. Local
storage can retain view and settings state, unfinished forms, pending submissions, and parts
of previously loaded history. A pending submission holds the amount, date, category, note and
type of a new, edited or deleted transaction until the server confirms the change. If the server refuses it, the entry
stays until you save it again, discard it or delete the account. It is encrypted like the
settings below. Switching accounts scopes the app's
queries and state to the active account. SDK files and unresolved submission metadata can
remain on the device so the original account can recover them. Some settings use Android
Keystore through platform APIs when available, with a compatibility fallback. The Firestore
cache lives in the app sandbox and uses the device's storage protections.

The app disables Android backup and excludes its data in cloud-backup and device-transfer
rules. On Android 13 and later, it asks the system to hide the background activity snapshot in Recents.
The system can still show a live preview when entering Recents directly from the app.
Normal screenshots, sharing, and accessibility continue to use system behavior. Reminder
notifications contain a generic prompt. Display privacy mode masks amounts in the app.

## Backups, exports and account deletion

Exports contain financial data. CSV contains dates, amounts, categories, types and notes.
A JSON backup can also include identifiers, category and budget settings, selected
preferences, recurrence rules and receipts. Android shares a temporary app-cache file
under a distinct read-only share URI. It attempts to remove the file after a failed share
and clears cached exports during account cleanup. Creating an export also prunes files older
than a day. Clearing app or site storage cannot recall downloads, copied documents, or
files received by other apps.

Each client remembers when you last exported a JSON backup, so that it can ask for a new one
once a month. This date is kept per account and only in that browser or on that device. It
stays after sign-out and is removed when you delete the account there.

Account deletion needs an online connection and password confirmation. The clients mark
the account as pending deletion, freeze ordinary writes, drain and verify the supported
Firestore data, and then remove the Firebase sign-in identity. An interrupted operation
can require signing back in and retrying. The Web app separately reports incomplete local
cleanup. Account deletion does not guarantee erasure of device caches, browser data that
the app cannot inspect, or copies you previously saved or shared.

## Deleted transactions

Deleting a transaction hides it everywhere at once. The next time the web app or the Android
app starts online with that account, its amount, note and date are overwritten on the server.
What stays is an empty row with its ID, category, type and revision, so that your other
devices learn of the deletion. Another device can hold the old content in its local cache
until it next synchronizes. Backup files and exports you saved earlier are not changed.
Transactions that Ausgegeben's former backend marked as deleted are kept as they are.

## Optional diagnostics

Web crash reporting is off by default. Where an endpoint is configured and reporting is
enabled, the app sends minimized technical error information to the project's diagnostic
endpoint using App Check. The reporting payload uses an allowlist that excludes transaction
details and account identifiers. The endpoint still receives normal network transport
metadata. Firebase processes sign-in, synchronization and App Check requests. Android uses
local diagnostics and has no separate crash-reporting SDK.

See [Security policy](../SECURITY.md) for reporting a security issue and
[Maintenance](maintenance.md) for operational assumptions.
