# Firebase & Synchronization Audit

> Audit of Cloud Firestore data model, security rules, indexes, offline persistence, listener lifecycle, backup/restore transactions, and cross-device preference synchronization.

## 1. Architecture Summary

- **Data scoping:** All user data lives strictly beneath `/users/{uid}`:
  - `expenses/{expenseId}`
  - `categories/{categoryId}`
  - `settings/preferences`
  - `categoryBudgets/{categoryId}`
  - `recurring/{templateId}` and `recurringReceipts/{receiptId}`
  - `restoreOperations/current`
- **Offline persistence:**
  - Android uses Firestore persistent disk cache with explicit `clearOfflineCache()` on sign-out.
  - Web defaults to memory cache for untrusted/shared devices and provides an opt-in "Trusted device" IndexedDB persistence toggle (`persistentLocalCache`) with multi-tab coordination (`firebaseCacheClearPeers.ts`).
- **Security rules (`firestore.rules`):** Unmodified in this overhaul to avoid unapproved production rule deployment and preserve 100% compatibility with older mobile clients. All new client preferences (`highContrast`, `privacyMode`) are intentionally local-device-only so `validPreferences` (`hasOnly(...)`) and the 10-value `themeMode` allowlist remain untouched.

## 2. Verified Defects Found & Fixed

| ID | Severity | Platform & Location | Defect | Remediation | Status |
|---|---|---|---|---|---|
| FB-01 | **P0** | Android `app/src/main/java/com/aus/ausgegeben/data/PreferencesCloudSync.kt` | `addSnapshotListener` omitted `MetadataChanges.INCLUDE`, causing brand-new accounts with an empty cache snapshot (`isFromCache == true`) to stall `ensureSeeded()` when transitioning to server confirmation. | Attached listener with `MetadataChanges.INCLUDE`, added `authoritativeRead` guard (preventing local defaults from overwriting unread cloud preferences), and exposed `syncing: StateFlow<Boolean>` to the Settings UI. | **Fixed & Tested** |
| FB-02 | **P0** | Web `web/src/services/backupFormat.ts`, `backupRestore.ts`, `backupReplace.ts` & Android `BackupFormat.kt`, `BackupRestoreRepository.kt` | `restoredCategoryRevision()` could return `0` for legacy v1 backups with `updatedAt: 0`, or write a revision lower than an already-newer server document, causing `firestore.rules` monotonic `updatedAt` rejection. | Enforced `backupRevision > 0` fallback to `now` and passed existing server `existingUpdatedAt` so restored revisions never regress below server state. | **Fixed & Tested** |
| FB-03 | **P0** | Web `web/src/services/preferencesSync.ts` & Android `PreferencesCloudSync.kt` | If a newer client wrote an unrecognized enum value (causing `parseRemote()` to return `null`), `writeRemote` treated the document as absent and risked overwriting newer cloud preferences. | Added forward-compatibility guard inspecting raw `updatedAt` before writing when `parseRemote()` returns `null`. | **Fixed & Tested** |
| FB-04 | **P0** | Android `app/src/main/java/com/aus/ausgegeben/data/auth/AuthRepository.kt` | During `signOut()`, if `clearAccountLocalState()` threw or the caller coroutine cancelled, `clearOfflineCache()` was skipped, risking cross-account local cache leakage on shared devices. | Wrapped both cleanup steps in `withContext(NonCancellable)` with independent `runSuspendCatching` blocks so both always run and the first failure is rethrown afterward. | **Fixed & Tested** |
| FB-05 | **P1** | Web `web/src/repositories/expenseRepository.ts` & `views/SettingsBackup.tsx` | Backup export read categories from cache (`getAllCategories()`), risking stale or incomplete category metadata on backup exports. | Added `getAllCategoriesFromServer()` using `getDocsFromServer()` and switched `exportBackup` to use it. | **Fixed & Tested** |
| FB-06 | **P1** | Web `web/src/repositories/expenseRepository.ts` (`settleOrQueue`) | Offline edits and deletes waited the full `QUEUED_WRITE_GRACE_MS` (4 seconds) before resolving as queued, making offline edits feel frozen. | Short-circuited `graceMs = isKnownOffline() ? 0 : QUEUED_WRITE_GRACE_MS` for instant offline responsiveness while keeping pending-write status visible. | **Fixed & Tested** |
| FB-07 | **P1** | Web `expenseRepository.ts` & Android `AppRepository.kt` | Expense/category edit mutations stamped `System.currentTimeMillis()` / `Date.now()` directly without clamping against a fast-clock stored `updatedAt`, risking rule rejections on slight device clock skew. | Stamped `Math.max(now, storedUpdatedAt)` / `maxOf(now, storedUpdatedAt)` on mutations. | **Fixed & Tested** |
| FB-08 | **P1** | Android `AppRepository.kt`, `Expense.kt`, `RecordScreen.kt`, `MainActivity.kt` | Pending offline writes had no per-row visual indicator, and failed queued background writes silently reverted without notifying the user. | Added `Expense.hasPendingWrites` populated from `doc.metadata.hasPendingWrites()`, rendered a `"Pending sync"` badge on affected rows, and surfaced `queuedWriteFailed: SharedFlow<String>` via snackbar in `MainActivity`. | **Fixed & Tested** |
| FB-09 | **P1** | Android `AppRepository.kt` & `RecurringRepository.kt` | Malformed Firestore document fields (e.g., string-encoded numeric amount or missing fields) could throw uncaught exceptions inside snapshot mapping. | Hardened `expenseFromDoc` and `RecurringRepository.getAll` with `runCatching` and safe `Number`/`String` parsing. | **Fixed & Tested** |

## 3. Proposed Future Enhancements (Not Implemented — Require Rules Deployment)

- **Dedicated `merchant` field & account/wallet entities:** Currently `firestore.rules` enforces strict `hasOnly(...)` field allowlists on `expenses`. Introducing multi-account balances or separate merchant fields requires a versioned schema migration and coordinated Firestore rules release.
- **Cloud-synced `highContrast` preference:** Can be added to `settings/preferences` in a future rules deployment if cross-device sync is desired; currently intentionally device-local so accessibility needs per display (e.g., OLED phone vs desktop monitor) can differ independently.
