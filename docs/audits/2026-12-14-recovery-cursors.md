# Ausgegeben · Durable capture and Merge cursors

Baseline `e731356f` on `codex/production-engineering-audit`. Implementation and tests `b143ccedf1150db411300a425a298ec4dad26c79`, with the scale follow-up in `4cb9ba3c`. This follow-up uses synthetic data and loopback Firebase emulators. The implementation uses Firebase Spark and the existing Firestore database. No deployment, signing, production configuration, or billing changes were made.

## PE-09 · Replace capture

Before this change, the Replace screen read the entire expense ledger for its confirmation and capture read it again under a time-limited lease. A stopped unsealed capture had to start its authoritative read over because ordinary writes could resume when the lease expired. Both confirmation screens now show backup and category counts plus an explicit removal warning, without fetching the ledger or showing an unverified deletion count.

Capture first writes the v1 metadata and a checkpoint in one commit. A checkpoint holds the source view stable even after the worker lease expires. Both clients read expenses and occurrence receipts in document-ID pages. The journal cursor and the corresponding staged chunks advance atomically. Each retry starts after the last committed source ID. If the last chunk still has capacity, only that unfinished chunk is reopened. Finalization writes the existing v1 chunk counts in bounded groups, then seals the metadata and snapshot in one transaction. Budget failures and process loss no longer invalidate completed pages. [Rules](../../firestore.rules) · [Web capture](../../web/src/services/backupSnapshot.ts) · [Android capture](../../app/src/main/java/com/aus/ausgegeben/data/BackupRestoreRepository.kt)

A live worker still excludes another recovery client. After expiry, the originating platform can resume, or the owner can explicitly cancel the unsealed capture and reopen ordinary writes. The account deletion marker can interrupt either path. Older software must upgrade before adopting a capture checkpoint it cannot interpret. No change was made to the recurring materializer’s server-read gate, backup format, or ordinary ledger pagination.

The first 30,000-row run exposed a lease regression after all 100 expense pages were committed. Each capture checkpoint had reset the four-minute capture lease to the standard one-minute batch lease. The transition after the last expense page arrived after that lease expired, and Firestore denied it. The capture cursor remained on the final source ID. Both clients now renew the four-minute capture lease with every checkpoint. Restart tests check the persisted lease renewal as well as the saved cursor.

The interruption test reads 300 source expenses, stops, recreates the SDK, and reads only the final source expense. Its multibyte notes force two chunks and exercise the unfinished-chunk path. Snapshot validation checks the full saved ID set separately. The source-read count excludes control documents and test verification reads. If a resumed capture proceeds to Replace, sealed reconciliation can still require its own deletion scan because the original raw ID list from the earlier process is unavailable. A failed uncommitted page can be read again.

## PE-09 · Merge

One `meta/mergeProgress` document stores the operation ID, backup fingerprint, recovery generation, platform and next batch. Category and expense batches use deterministic ID order. Each financial batch and its cursor advance in one Firestore commit, including an expense batch with no divergent rows. A retry of the same input on its originating platform starts from the committed cursor. A new backup, an intervening recovery generation, or a switch of platform starts a fresh Merge. The final preferences transaction clears the cursor so an explicit import after completion can reapply the backup. Account deletion drains the cursor. [Web Merge](../../web/src/services/backupRestore.ts) · [Android Merge](../../app/src/main/java/com/aus/ausgegeben/data/BackupRestoreRepository.kt)

The 401-row test interrupts after 400 committed expense rows. The next SDK reads one target ID, retains the first row’s revision, and finishes with all 401 rows. A Rules test rejected a losing batch that tried to advance an already committed cursor and verified that its companion expense update did not persist. The preference preflight still costs one read per attempt. Budget, recurring and preference work after the expense cursor can repeat on a late failure. A lost acknowledgement on the final transaction is indistinguishable from an intentional subsequent import of the same file.

## PE-10 · Stale ordinary writes

A second authenticated SDK queues a create and a field edit before Replace while its network is disabled. The replacement reuses the tracked expense because it already matches the backup. After recovery completes, Firestore accepts the queued create for a missing ID and accepts an edit whose revision equals the retained revision. The previously verified case in which recovery advances the row revision still rejects an older field update. The delete-generation protection remains in effect. This investigation changes neither the admission policy for ordinary creates and edits nor the existing mixed-version rollout requirements. [Emulator cases](../../web/emulator/backupReplace.test.ts)

PE-10 stays open for ordinary create and edit fencing after recovery. Full physical-device and historical installed-client validation remain release gates. PE-09’s remaining work includes the post-expense Merge phases and read costs outside the committed capture and Merge cursors. The emulator results measure logical operations under synthetic quota limits. Production billing and recovery timing remain unmeasured.

## Local verification

| Check | Result |
| --- | --- |
| Web unit and types | 819 unit tests passed in 73 files. TypeScript build check passed. |
| Firestore Rules | 160 passed in four suites, including expired capture write protection and stale Merge batch atomicity. |
| Web Firestore integration | 215 passed, five opt-in skips. |
| Capture process restart | The first worker logged `CAPTURE_CHECKPOINT_COMMITTED` and exited by `SIGKILL`. A separate Vitest process confirmed `PREPARING`, cursor `old-299`, and 300 captured rows from Firestore. It read one remaining source expense and sealed the 301-row snapshot. |
| Android canonical recovery | 17 passed, zero skips. The new production-path test covers staged capture after an interruption, a denied ordinary edit while capture is held, rollback of the assembled snapshot, and Merge with only one resumed target read. The same-account SDK contention case also passed. |
| Android named-document registry | Four unit tests passed, including deletion coverage for `meta/mergeProgress`. |
| Web fixture production build | Production environment and bundle guards passed. |

Both scale trials passed. Each initial capture read one document per source expense. The following counts are from retries after sealing under synthetic quota limits.

| Source expenses | Expense documents delivered | Expense writes including their checkpoints | Physical deletes | Further quota windows |
| ---: | ---: | ---: | ---: | ---: |
| 10,000 | 10,800 | 830 | 10,000 | 5 |
| 30,000 | 30,800 | 880 | 30,000 | 10 |

Two failed zero-delete attempts in each trial account for the 800 additional reads. Both trials checked all 801 target rows and verified an empty snapshot collection after dismissal. The counters exclude control-document reads, snapshot writes and cleanup, and Rules or index effects.

The first web emulator attempt had one timeout in the previous sealed-expense acknowledgement test at the 30-second ceiling. The full rerun passed with a 60-second allowance and real Rules. Intermediate TypeScript checks exposed an inference cycle in the cursor loop, and the registry tests detected the missing named-document fixture and maintenance entry. Those checks passed after the type and registry updates.

Local logs are in `.artifacts/recovery-cursors`. `process-capture-killed-final.log` contains the expected worker failure. `web-scale-process.log` records the 10,000-row result and the initial 30,000-row failure. `web-scale-retry.log` records the successful process restart and 30,000-row rerun. `web-suites-lease-final.log`, `web-unit-lease-final.log`, `web-build-lease-final.log`, `android-lease-final.log`, and `android-path-test.log` contain the other results.
