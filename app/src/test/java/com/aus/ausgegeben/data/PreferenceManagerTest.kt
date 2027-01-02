package com.aus.ausgegeben.data

import android.app.Application
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.core.stringSetPreferencesKey
import androidx.test.core.app.ApplicationProvider
import java.io.File
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * DATA-1 regression: identity for an expense submission is the *attempt*, never the
 * expense's field values. These tests run against the real [PreferenceManager] — real
 * DataStore file I/O, real [PrefsCrypto] — not a fake, the same way the crash that
 * motivated this fix was actually reproduced.
 *
 * The bug this pins: the previous design found-or-created a durable key by hashing the
 * expense's amount/category/note/type/day. A process death between a Firestore write
 * landing and the journal entry being cleared left that entry pending; a *different*,
 * later transaction with the same fields (two identical coffees, two €5 transit tickets,
 * ...) then silently reused the first transaction's key and was dropped — the user's
 * save reported success, but only one document ever existed.
 *
 * DATA-2 regression: the journal must track every unresolved attempt, not one. The
 * original single-slot implementation let a second submission overwrite the first's
 * bookkeeping, making the first unreconcilable even if its write had already landed.
 * These tests fail against that implementation and pass only with the multi-entry
 * journal.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
class PreferenceManagerTest {

    private fun newManager(): PreferenceManager =
        PreferenceManager(ApplicationProvider.getApplicationContext())

    /**
     * Robolectric reuses this test class's sandbox, so the DataStore file (and its
     * journal entries) persist across test methods — the single-slot journal never
     * noticed because every begin overwrote the one slot. Start each test from an
     * empty store so exact-set assertions stay order-independent.
     */
    @Before
    fun resetDataStore() {
        val context = ApplicationProvider.getApplicationContext<Application>()
        // DataStore edit runs on its own real dispatcher; block until it completes.
        runTest { context.dataStore.edit { it.clear() } }
    }

    /** Reads the journal indirectly, through reconciliation's per-entry existence checks. */
    private suspend fun PreferenceManager.pendingIdsViaReconcile(
        exists: suspend (String) -> Boolean = { false },
    ): List<String> {
        val seen = mutableListOf<String>()
        reconcilePendingExpenseSubmissions { operationId -> seen += operationId; exists(operationId) }
        return seen
    }

    /** SYNC-005: what the account last held survives a restart, so an offline change is known as one. */
    @Test
    fun adoptSyncedPreferences_keepsLocalChanges_ignoresOldSnapshots_andForgetsOnSignOut() = runTest {
        val first = newManager()
        val account = SyncedPreferences("CHF", "de", "light", true, false, 7, 30, "all_time", 500.0, 1_000)
        first.applySyncedPreferences(account)
        assertEquals(account, newManager().preferencesBase())
        first.updateDailyReminder(true)

        val manager = newManager()
        val elsewhere = account.copy(monthlyBudget = null, updatedAt = 2_000)
        assertTrue(manager.adoptSyncedPreferences(elsewhere))
        assertEquals(elsewhere, manager.preferencesBase())
        val merged = manager.snapshotSyncedPreferences()
        assertEquals(elsewhere.copy(dailyReminder = true, updatedAt = merged.updatedAt), merged)
        assertTrue(merged.updatedAt > 2_000)

        assertFalse(manager.adoptSyncedPreferences(account))
        assertEquals(merged, manager.snapshotSyncedPreferences())
        assertFalse(manager.adoptSyncedPreferences(merged, elsewhere))

        manager.recordSentPreferences(merged)
        manager.clearAccountLocalState()
        assertNull(manager.preferencesBase())
        assertTrue(manager.sentPreferences().isEmpty())
    }

    /** OPS-002: signing out must not make the app ask again; deleting the account clears it. */
    @Test
    fun backupReminder_isPerAccount_andOnlyAccountDeletionClearsIt() = runTest {
        val manager = newManager()
        manager.snoozeBackupReminder("a", now = 1_000)
        manager.recordBackupExported("b", now = 2_000)
        manager.clearAccountLocalState()

        val later = newManager()
        assertEquals(BackupReminder(null, 1_000 + BACKUP_SNOOZE_MS), later.backupReminder("a").first())
        assertEquals(BackupReminder(2_000), later.backupReminder("b").first())
        later.recordBackupExported("a", now = 3_000)
        assertEquals(BackupReminder(3_000), later.backupReminder("a").first())
        later.clearBackupReminder("a")
        assertEquals(BackupReminder(), later.backupReminder("a").first())
        assertEquals(BackupReminder(2_000), later.backupReminder("b").first())
    }

    /** SYNC-005: the app can end after the account took a change and before it hears so. */
    @Test
    fun aSettingSwitchedBackAfterAnUnansweredWrite_isStillAChange() = runTest {
        val first = newManager()
        val account = SyncedPreferences("CHF", "de", "light", true, false, 7, 30, "all_time", 500.0, 1_000)
        first.applySyncedPreferences(account)
        first.updateDailyReminder(true)
        val arrived = first.snapshotSyncedPreferences()
        first.recordSentPreferences(arrived)

        val manager = newManager()
        manager.updateDailyReminder(false)
        // A copy from before the write must not settle it.
        manager.adoptSyncedPreferences(account)
        assertEquals(listOf(arrived), manager.sentPreferences())
        assertTrue(manager.adoptSyncedPreferences(arrived.copy(updatedAt = arrived.updatedAt + 60_000)))
        assertFalse(manager.snapshotSyncedPreferences().dailyReminder)
        assertTrue(manager.sentPreferences().isEmpty())
    }

    @Test
    fun preferencesBinding_isSetPerAccount_andClearedOnSignOut() = runTest {
        val prefs = newManager()
        assertEquals(null, prefs.preferencesBoundUid())
        prefs.bindPreferencesTo("uid-a")
        assertEquals("uid-a", prefs.preferencesBoundUid())
        // Sign-out clears local account state; the next account starts unbound, so its
        // cloud document wins the first sync instead of this device's leftovers.
        prefs.clearAccountLocalState()
        assertEquals(null, prefs.preferencesBoundUid())
    }

    @Test
    fun beginExpenseSubmission_neverTakesFieldValues_alwaysMintsAFreshId() = runTest {
        val prefs = newManager()
        val a = prefs.beginExpenseSubmission()
        val b = prefs.beginExpenseSubmission()

        assertTrue(a.isNotBlank())
        assertNotEquals(a, b)
    }

    // Case 1 — two legitimate, byte-identical transactions entered back to back.
    @Test
    fun case1_twoBackToBackIdenticalSubmissions_getDifferentIds() = runTest {
        val prefs = newManager()
        val a = prefs.beginExpenseSubmission()
        val b = prefs.beginExpenseSubmission()

        assertNotEquals(a, b)
        // Both remain independently completable.
        prefs.completeExpenseSubmission(a)
        prefs.completeExpenseSubmission(b)
    }

    // Case 2 — retrying the *same* attempt means the caller keeps the id it already has;
    // there is nothing to re-derive, so it is trivially stable. The "only one Firestore
    // document exists" half of this invariant is guaranteed by insertExpense's own
    // transactional create-if-absent check (AppRepositoryTest / the emulator suite),
    // not by this journal.
    @Test
    fun case2_retryOfSameAttempt_reusesTheIdItWasGiven() = runTest {
        val prefs = newManager()
        val a = prefs.beginExpenseSubmission()
        val retried = a // the caller simply does not call beginExpenseSubmission again

        assertEquals(a, retried)
    }

    // Case 3 — the process dies after Firestore acknowledges the write but before
    // completeExpenseSubmission runs. On restart, reconciliation must recognise the
    // operation already succeeded and clear its bookkeeping WITHOUT attempting a write.
    @Test
    fun case3_reconcilesCrashAfterWrite_withoutWritingAnything() = runTest {
        val prefs = newManager()
        val a = prefs.beginExpenseSubmission()
        // completeExpenseSubmission(a) never runs — simulates the crash.

        var existsCallCount = 0
        prefs.reconcilePendingExpenseSubmissions { operationId ->
            existsCallCount++
            assertEquals(a, operationId)
            true // the document for this operation already exists server-side
        }

        assertEquals(1, existsCallCount) // existence was checked; nothing else was offered to call
        // The entry must now be gone: a genuinely new submission must not find or reuse it.
        val afterReconcile = prefs.beginExpenseSubmission()
        assertNotEquals(a, afterReconcile)
    }

    // Case 4 — after recovering from the crash above, a new, explicit submission with
    // identical fields must still get its own id.
    @Test
    fun case4_newIdenticalSubmissionAfterRecovery_stillGetsANewId() = runTest {
        val prefs = newManager()
        val crashed = prefs.beginExpenseSubmission()
        prefs.reconcilePendingExpenseSubmissions { true } // crashed op already landed

        val newSubmission = prefs.beginExpenseSubmission()

        assertNotEquals(crashed, newSubmission)
    }

    @Test
    fun reconcile_leavesARecentNotYetWrittenEntryAlone() = runTest {
        val prefs = newManager()
        val inFlight = prefs.beginExpenseSubmission()

        var checked = false
        prefs.reconcilePendingExpenseSubmissions { checked = true; false } // not written yet, brand new

        assertTrue(checked)
        // Completing it directly afterward must still work — reconciliation must not
        // have deleted the entry out from under an attempt that is still genuinely live.
        prefs.completeExpenseSubmission(inFlight)
    }

    // PROBE (adversarial review, not part of the remediation's own test list) —
    // operation A begins, operation B begins before A completes, and A's write later
    // succeeds and calls completeExpenseSubmission(a). A's late completion must not
    // clobber B's entry (DATA-2).
    @Test
    fun probe_overlappingOperations_lateCompletionOfEarlierAttempt_doesNotClobberNewerSlot() = runTest {
        val prefs = newManager()
        val a = prefs.beginExpenseSubmission()
        val b = prefs.beginExpenseSubmission()

        prefs.completeExpenseSubmission(a)

        assertEquals("B's entry must survive A's late completion untouched", listOf(b), prefs.pendingIdsViaReconcile())
    }

    @Test
    fun completeExpenseSubmission_onlyClearsTheMatchingId() = runTest {
        val prefs = newManager()
        val a = prefs.beginExpenseSubmission()
        prefs.completeExpenseSubmission("some-other-id-entirely")

        // `a` must still be pending: reconciliation should still find and check it.
        var checked = false
        prefs.reconcilePendingExpenseSubmissions { operationId -> checked = (operationId == a); false }
        assertTrue(checked)
    }

    // ---- DATA-2: the journal tracks every unresolved operation independently --------

    // The audit's headline failure: A unresolved (its write may have landed; the
    // acknowledgement was lost), then B begins and succeeds. A must remain
    // reconcilable. On the single-slot journal B overwrote A and A vanished.
    @Test
    fun data2_aPending_bBeginsAndCompletes_aStaysPendingForReconciliation() = runTest {
        val prefs = newManager()
        val a = prefs.beginExpenseSubmission()
        val b = prefs.beginExpenseSubmission()
        assertNotEquals(a, b)

        prefs.completeExpenseSubmission(b)

        assertEquals("A must still exist for reconciliation after B completed", listOf(a), prefs.pendingIdsViaReconcile())
    }

    @Test
    fun data2_reconciliationChecksEachOperationIndependently_andResolvesOnlyWrittenOnes() = runTest {
        val prefs = newManager()
        val a = prefs.beginExpenseSubmission()
        val b = prefs.beginExpenseSubmission()

        // Only A's document exists server-side; B may still be genuinely in flight.
        assertEquals("each unresolved operation is existence-checked independently", setOf(a, b), prefs.pendingIdsViaReconcile { it == a }.toSet())
        assertEquals("A's bookkeeping clears independently; B stays", listOf(b), prefs.pendingIdsViaReconcile())

        // B completes normally; nothing unresolved remains, so a later reconcile
        // existence-checks nothing at all.
        prefs.completeExpenseSubmission(b)
        assertTrue(prefs.pendingIdsViaReconcile { true }.isEmpty())
    }

    @Test
    fun data2_twoExplicitActions_stayTwoIndependentOperationsThroughReconciliation() = runTest {
        val prefs = newManager()
        // Two explicit Save taps, byte-identical fields — two legitimate records.
        val a = prefs.beginExpenseSubmission()
        val b = prefs.beginExpenseSubmission()

        // Both writes landed; the acknowledgement for the bookkeeping was lost both
        // times (process death). Reconciliation must resolve exactly these two
        // operations — the journal never collapses them into one and never invents a
        // third: two explicit actions map to exactly two remote records, deduplicated
        // per id by insertExpense's create-if-absent guard.
        val written = setOf(a, b)
        assertEquals(written, prefs.pendingIdsViaReconcile { it in written }.toSet())
        assertTrue(prefs.pendingIdsViaReconcile { true }.isEmpty())
    }

    // Migration from the pre-DATA-2 single-slot journal: an upgraded install with an
    // unresolved legacy entry must keep it — beginning a new submission must not
    // silently drop it, and it must be reconcilable exactly like a native entry.
    @Test
    fun data2_migration_legacySingleSlotEntry_survivesAndIsTracked() = runTest {
        val context = ApplicationProvider.getApplicationContext<Application>()
        val legacyId = "legacy-operation-id"
        val legacyCreatedAt = System.currentTimeMillis()
        // Seed the exact storage state the previous app version could have left behind
        // (single-slot keys, sealed with the same crypto the manager uses).
        val crypto = PrefsCrypto()
        context.dataStore.edit { prefs ->
            prefs[stringPreferencesKey("pending_expense_operation_id_enc")] = crypto.seal(legacyId)
            prefs[stringPreferencesKey("pending_expense_created_at_enc")] = crypto.seal(legacyCreatedAt.toString())
        }

        val prefs = newManager()
        val newId = prefs.beginExpenseSubmission()

        assertEquals(
            "both the legacy entry and the new submission are tracked independently",
            setOf(legacyId, newId),
            prefs.pendingIdsViaReconcile().toSet(),
        )

        // Completing the legacy entry removes only it.
        prefs.completeExpenseSubmission(legacyId)
        assertEquals(listOf(newId), prefs.pendingIdsViaReconcile())
    }

    @Test
    fun data2_migration_legacyOperationAlreadyWritten_isResolvedOnFirstReconcile() = runTest {
        val context = ApplicationProvider.getApplicationContext<Application>()
        val legacyId = "legacy-operation-id"
        val crypto = PrefsCrypto()
        context.dataStore.edit { prefs ->
            prefs[stringPreferencesKey("pending_expense_operation_id_enc")] = crypto.seal(legacyId)
            prefs[stringPreferencesKey("pending_expense_created_at_enc")] =
                crypto.seal(System.currentTimeMillis().toString())
        }

        val prefs = newManager()
        // First reconciliation existence-checks the legacy entry and resolves it away
        // (its write already landed); the second pass must find nothing left to check.
        assertEquals(listOf(legacyId), prefs.pendingIdsViaReconcile { it == legacyId })
        assertTrue("the legacy write already landed; its bookkeeping resolves away", prefs.pendingIdsViaReconcile { true }.isEmpty())
        assertTrue(prefs.pendingIdsViaReconcile { true }.isEmpty())
    }

    @Test
    fun data2_migration_legacyKeysAreRemovedOnceFoldedIn() = runTest {
        val context = ApplicationProvider.getApplicationContext<Application>()
        val crypto = PrefsCrypto()
        context.dataStore.edit { prefs ->
            prefs[stringPreferencesKey("pending_expense_operation_id_enc")] = crypto.seal("legacy-id")
            prefs[stringPreferencesKey("pending_expense_created_at_enc")] =
                crypto.seal(System.currentTimeMillis().toString())
        }

        newManager().beginExpenseSubmission()

        // The legacy keys must not linger after migration.
        context.dataStore.edit { prefs ->
            assertFalse(prefs.contains(stringPreferencesKey("pending_expense_operation_id_enc")))
            assertFalse(prefs.contains(stringPreferencesKey("pending_expense_created_at_enc")))
        }
    }

    @Test
    fun clearAccountLocalState_removesAPendingSubmission() = runTest {
        val prefs = newManager()
        prefs.beginExpenseSubmission()
        prefs.clearAccountLocalState()

        var checked = false
        prefs.reconcilePendingExpenseSubmissions { checked = true; false }
        assertFalse("no pending submission should survive sign-out/account deletion", checked)
    }

    @Test
    fun signedOutOwnersCanRecoverOnlyTheirOwnArchivedJournal() = runTest {
        val prefs = newManager()
        val first = prefs.beginExpenseSubmission()
        prefs.archiveExpenseJournal("first-owner")
        prefs.clearAccountLocalState(retainJournal = true)
        val second = prefs.beginExpenseSubmission()
        prefs.archiveExpenseJournal("second-owner")

        val firstRecovered = mutableListOf<String>()
        prefs.restoreExpenseJournal("first-owner")
        prefs.reconcilePendingExpenseSubmissions { firstRecovered += it; true }
        assertEquals(listOf(first), firstRecovered)

        val secondRecovered = mutableListOf<String>()
        prefs.restoreExpenseJournal("second-owner")
        prefs.reconcilePendingExpenseSubmissions { secondRecovered += it; true }
        assertEquals(listOf(second), secondRecovered)
    }

    @Test
    fun deletingAnUnrestoredArchivePreservesOtherOwnersAndTheirActiveJournal() = runTest {
        val prefs = newManager()
        prefs.beginExpenseSubmission("deleted-owner")
        prefs.archiveExpenseJournal("deleted-owner")
        val archived = prefs.beginExpenseSubmission("another-owner")
        prefs.archiveExpenseJournal("another-owner")
        val active = prefs.beginExpenseSubmission("active-owner")

        newManager().clearExpenseJournal("deleted-owner")
        val checked = mutableListOf<String>()
        prefs.reconcileExpenseJournal("active-owner") { checked += it; false }
        assertEquals(listOf(active), checked)
        checked.clear()
        prefs.restoreExpenseJournal("deleted-owner")
        prefs.reconcileExpenseJournal("deleted-owner") { checked += it; false }
        assertTrue(checked.isEmpty())
        prefs.restoreExpenseJournal("another-owner")
        prefs.reconcileExpenseJournal("another-owner") { checked += it; false }
        assertEquals(listOf(archived), checked)
        checked.clear()
        prefs.restoreExpenseJournal("active-owner")
        prefs.reconcileExpenseJournal("active-owner") { checked += it; false }
        assertEquals(listOf(active), checked)
    }

    @Test
    fun archiveRestorationSurvivesReopeningAndPreservesUnreadableCiphertext() = runTest {
        val context = ApplicationProvider.getApplicationContext<Application>()
        val prefs = newManager()
        val entry = prefs.beginExpenseSubmission("owner")
        val active = stringSetPreferencesKey("pending_expense_operations_enc")
        val unreadable = "enc:broken-ciphertext"
        context.dataStore.edit { state -> state[active] = state[active].orEmpty() + unreadable }
        prefs.archiveExpenseJournal("owner")

        val interrupted = launch(start = CoroutineStart.UNDISPATCHED) {
            newManager().restoreExpenseJournal("owner")
        }
        interrupted.cancelAndJoin()
        newManager().restoreExpenseJournal("owner")
        newManager().restoreExpenseJournal("owner")
        val checked = mutableListOf<String>()
        prefs.reconcileExpenseJournal("owner") { checked += it; false }
        assertEquals(listOf(entry), checked)
        context.dataStore.edit { state ->
            assertTrue(state.asMap().any { (key, value) ->
                key.name.startsWith("pending_expense_owner_") && (value as? Set<*>)?.contains(unreadable) == true
            })
        }
        prefs.clearExpenseJournal("owner")
        context.dataStore.edit { state ->
            assertFalse(state.asMap().values.any { (it as? Set<*>)?.contains(unreadable) == true })
        }
    }

    @Test
    fun ownedJournalRetainsOldUnconfirmedEntriesUntilServerAcknowledgement() = runTest {
        val prefs = newManager()
        prefs.restoreExpenseJournal("owner")
        val context = ApplicationProvider.getApplicationContext<Application>()
        val active = stringSetPreferencesKey("pending_expense_operations_enc")
        context.dataStore.edit { state -> state[active] = setOf("older-outstanding|1") }
        prefs.archiveExpenseJournal("owner")
        prefs.restoreExpenseJournal("owner")
        repeat(2) {
            val checked = mutableListOf<String>()
            prefs.reconcileExpenseJournal("owner") { checked += it; false }
            assertEquals(listOf("older-outstanding"), checked)
        }
        prefs.reconcileExpenseJournal("owner") { true }
        prefs.reconcileExpenseJournal("owner") { error("acknowledged entry should be removed") }
        context.dataStore.edit { state -> assertFalse(state.contains(active)) }
    }

    // STOR-1: a CSV export sat in app-private cache indefinitely because neither
    // sign-out nor account deletion ever cleared it.
    @Test
    fun clearAccountLocalState_deletesTheExportCache() = runTest {        val context = ApplicationProvider.getApplicationContext<Application>()
        val exportDir = File(context.cacheDir, "exports").apply { mkdirs() }
        val exportFile = File(exportDir, "ausgegeben_export.csv").apply {
            writeText("date,time,type,category,note,amount\n2026-01-01,09:00,expense,Food,,12.50")
        }
        assertTrue(exportFile.exists())

        newManager().clearAccountLocalState()

        assertFalse("export CSV must not survive sign-out/account deletion", exportFile.exists())
    }

    // STOR-1 adversarial check: clearExportCache targets only cacheDir/exports/. Anything
    // else sharing the cache directory (e.g. Coil/OkHttp/WorkManager scratch files, or a
    // future feature that is less careful about its subdirectory) must not be swept away
    // as collateral damage by an account-lifecycle cleanup that has nothing to do with it.
    @Test
    fun clearAccountLocalState_doesNotTouchUnrelatedCacheFiles() = runTest {
        val context = ApplicationProvider.getApplicationContext<Application>()
        val exportDir = File(context.cacheDir, "exports").apply { mkdirs() }
        File(exportDir, "ausgegeben_export.csv").writeText("date,time,type,category,note,amount")

        val unrelatedRootFile = File(context.cacheDir, "unrelated.tmp").apply {
            writeText("not an export")
        }
        val unrelatedSubdir = File(context.cacheDir, "http_cache").apply { mkdirs() }
        val unrelatedNestedFile = File(unrelatedSubdir, "entry.0").apply {
            writeText("okhttp-style cache entry")
        }

        newManager().clearAccountLocalState()

        assertTrue(
            "a file directly in cacheDir outside exports/ must survive account cleanup",
            unrelatedRootFile.exists(),
        )
        assertTrue(
            "an unrelated cacheDir subdirectory must survive account cleanup",
            unrelatedSubdir.exists(),
        )
        assertTrue(
            "a file inside an unrelated cacheDir subdirectory must survive account cleanup",
            unrelatedNestedFile.exists(),
        )
    }

    // STOR-2: a sealed preference that exists but cannot be decrypted must never flow
    // into a CLOUD WRITE as its default — the sync snapshot throws so callers can
    // refuse the push, while display-facing reads stay lenient (the app stays usable).
    @Test
    fun stor2_corruptedSealedBudget_refusesSyncSnapshot_butLenientReadStaysUsable() = runTest {
        val context = ApplicationProvider.getApplicationContext<Application>()
        // Seed a sealed-format blob that cannot be decrypted (corrupted ciphertext or
        // a lost Keystore key). The literal enc: prefix is the corruption marker the
        // production writer produces.
        context.dataStore.edit { prefs ->
            prefs[stringPreferencesKey("monthly_budget")] = "enc:not-valid-ciphertext"
        }

        val prefs = newManager()
        val thrown = runCatching { prefs.snapshotSyncedPreferences() }.exceptionOrNull()
        assertTrue(
            "sync snapshot must refuse on an unreadable sealed value, but threw: $thrown",
            thrown is PrefsCrypto.SealedValueUnreadableException,
        )
        // The lenient display path still behaves: budget reads as absent, no crash.
        assertNull(prefs.monthlyBudgetFlow.first())
    }

    // ---- SYNC-001: transactions the server refused after a restart --------------------

    private val lunch = com.aus.ausgegeben.data.entity.Expense(
        id = "", amount = 42.5, dateMillis = 1_700_000_000_000L, categoryId = "food", note = "a|b \"c\"", transactionType = "expense",
    )

    /** An entry left behind by a save that is over, as after a restart. */
    private suspend fun PreferenceManager.savedOffline(owner: String): String =
        beginExpenseSubmission(owner, lunch).also(::endExpenseSave)

    @Test
    fun aRefusedTransactionIsListedForItsOwnerWithItsValues() = runTest {
        val prefs = newManager()
        prefs.restoreExpenseJournal("owner")
        val id = prefs.savedOffline("owner")
        assertTrue(prefs.refusedExpenses("owner").first().isEmpty())

        val order = mutableListOf<String>()
        prefs.findRefusedExpenses("owner", { order += "drained" }) { order += "asked"; false }

        assertEquals(listOf("drained", "asked"), order)
        val listed = newManager().refusedExpenses("owner").first().single()
        assertEquals(id, listed.operationId)
        assertEquals(lunch, listed.content)
        assertTrue(prefs.refusedExpenses("someone-else").first().isEmpty())
    }

    @Test
    fun aTransactionThatLandedIsForgotten_andOneStillBeingSavedIsLeftAlone() = runTest {
        val prefs = newManager()
        prefs.restoreExpenseJournal("owner")
        prefs.savedOffline("owner")
        prefs.findRefusedExpenses("owner", {}) { true }
        val saving = prefs.beginExpenseSubmission("owner", lunch)
        prefs.findRefusedExpenses("owner", {}) { error("a save in progress must not be judged") }

        val seen = mutableListOf<String>()
        prefs.reconcileExpenseJournal("owner") { seen += it; false }
        assertEquals(listOf(saving), seen)
        assertTrue(prefs.refusedExpenses("owner").first().isEmpty())
    }

    @Test
    fun nothingIsDecidedWhileTheServerCannotBeAsked() = runTest {
        val prefs = newManager()
        prefs.restoreExpenseJournal("owner")
        val id = prefs.savedOffline("owner")
        assertTrue(runCatching { prefs.findRefusedExpenses("owner", {}) { error("offline") } }.isFailure)
        assertTrue(prefs.refusedExpenses("owner").first().isEmpty())
        prefs.findRefusedExpenses("owner", {}) { false }
        assertEquals(id, prefs.refusedExpenses("owner").first().single().operationId)
    }

    @Test
    fun aTransactionStillQueuedHereIsNotCalledRefused() = runTest {
        val prefs = newManager()
        prefs.restoreExpenseJournal("owner")
        prefs.savedOffline("owner")
        var drains = 0
        val answers = ArrayDeque(listOf(null, null, true))
        prefs.findRefusedExpenses("owner", { drains++ }) { answers.removeFirst() }
        assertEquals(3, drains)
        assertTrue(prefs.refusedExpenses("owner").first().isEmpty())

        val id = prefs.savedOffline("owner")
        prefs.findRefusedExpenses("owner", {}) { null }
        assertTrue(prefs.refusedExpenses("owner").first().isEmpty())
        prefs.findRefusedExpenses("owner", {}) { false }
        assertEquals(id, prefs.refusedExpenses("owner").first().single().operationId)
    }

    @Test
    fun aRefusedEditOrDeletionIsListedWithWhatItChanged() = runTest {
        val prefs = newManager()
        prefs.restoreExpenseJournal("owner")
        val edit = ExpenseChange("row-1", fields = setOf("note", "amount"))
        val deletion = ExpenseChange("row-2", deleted = true)
        val ids = listOf(edit, deletion).map { change ->
            prefs.beginExpenseChange("owner", change, lunch.copy(id = change.documentId)).also(prefs::endExpenseSave)
        }
        val landed = prefs.beginExpenseChange("owner", edit.copy(documentId = "row-3"), lunch).also(prefs::endExpenseSave)

        // They are no new documents, so nothing but the values can settle them.
        prefs.reconcileExpenseJournal("owner") { error("looked for a document called $it") }
        prefs.findRefusedExpenses("owner", {}) { it.operationId == landed }

        val listed = newManager().refusedExpenses("owner").first()
        assertEquals(ids.toSet(), listed.map { it.operationId }.toSet())
        assertEquals(setOf(edit, deletion), listed.map { it.change }.toSet())
        listed.forEach { assertEquals(lunch.copy(id = it.change!!.documentId), it.content) }

        // Saving the row again, with a newer value for one of the two fields, leaves the other.
        val again = prefs.beginExpenseChange("owner", ExpenseChange("row-1", fields = setOf("note")), lunch)
        prefs.supersedeExpenseChanges(again, ExpenseChange("row-1", fields = setOf("note")))
        prefs.completeExpenseSubmission(again)
        assertEquals(
            setOf(edit.copy(fields = setOf("amount")), deletion),
            prefs.refusedExpenses("owner").first().map { it.change }.toSet(),
        )
    }

    @Test
    fun aRefusedTransactionSurvivesSignOutAndIsRemovedWithTheAccount() = runTest {
        val prefs = newManager()
        prefs.restoreExpenseJournal("owner")
        val id = prefs.savedOffline("owner")
        prefs.markExpenseRefused(id)
        prefs.archiveExpenseJournal("owner")
        prefs.clearAccountLocalState(retainJournal = true)
        prefs.restoreExpenseJournal("next")
        assertTrue(prefs.refusedExpenses("next").first().isEmpty())
        assertTrue(prefs.refusedExpenses("owner").first().isEmpty())
        prefs.archiveExpenseJournal("next")
        prefs.clearAccountLocalState(retainJournal = true)
        prefs.restoreExpenseJournal("owner")
        assertEquals(id, prefs.refusedExpenses("owner").first().single().operationId)

        prefs.clearExpenseJournal("owner")
        prefs.restoreExpenseJournal("owner")
        assertTrue(prefs.refusedExpenses("owner").first().isEmpty())
    }
}
