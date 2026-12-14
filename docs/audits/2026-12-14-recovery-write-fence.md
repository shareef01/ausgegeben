# Ausgegeben · Recovery generation fencing for ordinary expense writes

Baseline `6f41b6d2` on `codex/production-engineering-audit`. Implementation and tests `319ee4302924f4ee949bbb9e6c34c9285657c2dd`. All checks ran against synthetic data and loopback Firebase emulators. No deployment, signing, production configuration, or billing changes were made.

## PE-10 · Ordinary create and edit fencing

Before this change, `deleteFence` prevented stale offline deletes from crossing a completed recovery, while queued offline creates and field edits could still land after recovery completed whenever the target ID was absent or its `updatedAt` revision survived Replace reuse.

Firestore Rules now validate an optional `writeFence` map (`{ generation, nonce }`, with a 36-character UUID `nonce`) on expense documents and enforce `hasExpenseWriteFence(userId, updating)` on ordinary creates and edits. Accounts that have never run a recovery (`generation == ''`) remain compatible with legacy writes without `writeFence`. Once a recovery journal exists (`<operationId>:<phase>`), ordinary expense creates and updates must carry the current recovery generation, and updates must supply a fresh `writeFence` that differs from the stored row so a legacy field patch cannot inherit a current fence on merge. Active recovery writers remain authorized through `restoreExpenseWriter(userId)`. [Rules](../../firestore.rules)

Both Web and Android clients attach a fresh `writeFence` for the observed recovery generation across ordinary creates, edits, category-deletion/orphan reassignments, category-type migrations, Merge expense upserts, and recurring materializations. `matchesRestoredExpense` ignores `writeFence` during overwrite comparisons so Replace and Rollback reuse semantics remain intact. [Web repository](../../web/src/repositories/expenseRepository.ts) · [Web restore](../../web/src/services/backupRestore.ts) · [Android repository](../../app/src/main/java/com/aus/ausgegeben/data/AppRepository.kt) · [Android restore](../../app/src/main/java/com/aus/ausgegeben/data/BackupRestoreRepository.kt)

## Cross-client and Rules verification

- **Web emulator (`backupReplace.test.ts`)**: Queues four offline writes before a Replace+resume that preserves the tracked row's `updatedAt` revision (fenced create, legacy create, fenced edit, legacy edit). All four are rejected with `permission-denied` on reconnect; subsequent online edits and creates succeed, and a legacy partial update attempting to inherit the stored `writeFence` is rejected.
- **Cross-client Android/Web (`rel14_queuedAndroidCreatesAndEditsCannotCrossWebRecovery`)**: Android queues an offline create and edit while disconnected; an independent Web SDK completes Replace+resume preserving the tracked row's `updatedAt`. After Android reconnects and flushes pending writes, neither stale write lands, and subsequent online Android edits and creates succeed.
- **Firestore Rules (`firestore.rules.test.ts`)**: Verifies post-recovery creates reject missing, stale-generation, malformed-nonce, and extra-field `writeFence` payloads, and post-recovery updates reject omitted fences, reused nonces, and stale generations while accepting a matching generation with a fresh nonce.

## Local verification

| Check | Result |
| --- | --- |
| Web unit and types | 819 unit tests passed in 73 files. `tsc --noEmit` passed. |
| Firestore Rules | 161 passed in 4 suites, including post-recovery `writeFence` create and edit enforcement. |
| Web Firestore integration | 215 passed, 5 opt-in skips. |
| Android canonical recovery | 18 executed, 0 skipped (`PASS`), including `rel1` and `rel14_queuedAndroidCreatesAndEditsCannotCrossWebRecovery`. |
| Web production build | `tsc -b && vite build` passed. |

Local logs are in `.artifacts/recovery-write-fence`: `web-unit.log`, `web-emulator.log`, `android.log`, and `web-build.log`.

## Remaining gates

Mixed-version rollout ordering (upgrading clients before deploying the stricter `writeFence` rule for accounts with a `meta/restoreOperation` document), physical-device validation, and non-expense post-Merge read costs remain outside this change.
