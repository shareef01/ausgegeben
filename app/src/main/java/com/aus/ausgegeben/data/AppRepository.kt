package com.aus.ausgegeben.data

import android.content.Context
import android.content.res.Configuration
import android.os.LocaleList
import android.util.Log
import com.aus.ausgegeben.R
import com.aus.ausgegeben.data.FirestoreClient
import com.aus.ausgegeben.data.entity.Category
import com.aus.ausgegeben.data.entity.Expense
import com.aus.ausgegeben.data.auth.AuthRepository
import com.aus.ausgegeben.util.BackupFormat
import com.aus.ausgegeben.util.CategoryDedupe
import com.aus.ausgegeben.util.ConnectivityObserver
import com.aus.ausgegeben.util.CurrencyUtils
import com.aus.ausgegeben.util.RestoreUtils
import com.aus.ausgegeben.util.ReplacePlanner
import com.aus.ausgegeben.util.expenseDocumentId
import com.aus.ausgegeben.util.runSuspendCatching
import com.google.firebase.firestore.AggregateField
import com.google.firebase.firestore.AggregateSource
import com.google.firebase.firestore.DocumentSnapshot
import com.google.firebase.firestore.FieldPath
import com.google.firebase.firestore.FieldValue
import com.google.firebase.firestore.FirebaseFirestoreException
import com.google.firebase.firestore.Query
import com.google.firebase.firestore.SetOptions
import com.google.firebase.firestore.Source
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withTimeoutOrNull
import com.google.android.gms.tasks.Task
import java.util.UUID
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import com.aus.ausgegeben.util.RecurringBackupSection
import dagger.hilt.android.qualifiers.ApplicationContext
import javax.inject.Inject
import javax.inject.Singleton

internal fun expenseRecoveryGeneration(operation: DocumentSnapshot?): String =
    if (operation?.exists() == true) "${operation.getString("operationId")}:${operation.getString("phase")}" else ""

internal fun expenseWriteFence(generation: String) = mapOf("generation" to generation, "nonce" to UUID.randomUUID().toString())

@Singleton
class AppRepository @Inject constructor(
    @ApplicationContext private val appContext: Context,
    private val authRepository: AuthRepository,
    private val preferenceManager: PreferenceManager,
    private val firestoreClient: FirestoreClient,
    private val recurringRepository: RecurringRepository,
) : CategoryActions, ExpenseActions, AccountActions {
    constructor(
        appContext: Context,
        authRepository: AuthRepository,
        preferenceManager: PreferenceManager,
        firestoreClient: FirestoreClient,
    ) : this(appContext, authRepository, preferenceManager, firestoreClient, RecurringRepository(firestoreClient, authRepository))
    private val firestore get() = firestoreClient.get()

    private val backupRestore = BackupRestoreRepository(
        object : BackupRestoreHost {
            override val firestore get() = this@AppRepository.firestore
            override fun uid() = this@AppRepository.uid()
            override fun requireVerifiedEmail() = this@AppRepository.requireVerifiedEmail()
            override fun catCol(uid: String) = this@AppRepository.catCol(uid)
            override fun catDoc(uid: String, id: String) = this@AppRepository.catDoc(uid, id)
            override fun expCol(uid: String) = this@AppRepository.expCol(uid)
            override fun expDoc(uid: String, id: String) = this@AppRepository.expDoc(uid, id)
            override fun budgetCol(u: String) = this@AppRepository.budgetCol(u)
            override fun settingsPrefsDoc(uid: String) = this@AppRepository.settingsPrefsDoc(uid)
            override fun restoreOpDoc(uid: String) = this@AppRepository.restoreOpDoc(uid)
            override fun snapshotCol(uid: String) = this@AppRepository.snapshotCol(uid)
            override fun snapshotDoc(uid: String, id: String) = this@AppRepository.snapshotDoc(uid, id)
            override fun categoryFromDoc(doc: DocumentSnapshot) = this@AppRepository.categoryFromDoc(doc)
            override fun expenseFromDoc(doc: DocumentSnapshot) = this@AppRepository.expenseFromDoc(doc)
            override fun legacyExpenseFields(m: Map<String, Any?>) = this@AppRepository.legacyExpenseFields(m)
            override fun roundAmount(amount: Double) = this@AppRepository.roundAmount(amount)
            override suspend fun applyBudgetCollection(
                u: String,
                budgets: List<com.aus.ausgegeben.data.entity.CategoryBudget>,
                replace: Boolean,
                fenceUpdate: (() -> Map<String, Any>)?,
            ) = this@AppRepository.applyBudgetCollection(u, budgets, replace, fenceUpdate)
            override suspend fun applyRecurringCollection(
                u: String,
                section: RecurringBackupSection,
                replace: Boolean,
                fenceUpdate: (() -> Map<String, Any>)?,
                deleteExtraReceipts: Boolean,
            ) = this@AppRepository.applyRecurringCollection(u, section, replace, fenceUpdate, deleteExtraReceipts)
            override suspend fun restoreCategoryBudget(
                u: String,
                budget: com.aus.ausgegeben.data.entity.CategoryBudget,
                extraWrite: ((com.google.firebase.firestore.Transaction) -> Unit)?,
            ) = commitCategoryBudget(u, budget.categoryId, budget, null, checkRevision = false, extraWrite = extraWrite)
            override suspend fun restoreRecurringTemplate(
                u: String,
                template: com.aus.ausgegeben.data.entity.RecurringTemplate,
                extraWrite: ((com.google.firebase.firestore.Transaction) -> Unit)?,
            ) = recurringRepository.restoreTemplate(u, template, template.id, extraWrite = extraWrite)
            override suspend fun restoreRecurringReceiptBatch(
                u: String,
                receipts: List<com.aus.ausgegeben.util.OccurrenceReceipt>,
                extraWrite: ((com.google.firebase.firestore.WriteBatch) -> Unit)?,
            ) = recurringRepository.restoreReceiptBatch(u, receipts, extraWrite)
        },
        preferenceManager,
    )
    internal val allTimeHistoryStore = AllTimeHistoryStore(
        firestoreProvider = { firestore },
        currentUidProvider = { authRepository.currentUserId },
        expenseFromDoc = { expenseFromDoc(it) },
        persistence = AllTimeHistoryStore.SqliteHistoryPersistence(appContext),
    )

    companion object {
        const val UNCATEGORIZED_ID = "0"
        private const val TAG = "AppRepository"

        /**
         * How long a save waits for the server to acknowledge a write before treating it
         * as queued in the on-disk cache. Online acknowledgements normally arrive well inside it.
         */
        internal const val QUEUED_WRITE_GRACE_MS = 4_000L
        private const val CONFIRM_ABSENT_MS = 2_000L
        /** Soft cap matching web getAllExpensesCapped — unbounded listeners burn quota. */
        const val ALL_EXPENSES_SOFT_CAP = 5_000L
        private const val CATEGORY_MIGRATION_STATE = "migrating"
        private const val ORPHAN_PAGE_SIZE = 450L
        private const val CLEAR_DELETED_PAGE_SIZE = 300L

        /** What a deleted transaction is overwritten with. Same as in firestore.rules. */
        private val clearedExpenseContent = mapOf(
            "amount" to 0.01, "note" to "", "dateMillis" to 946_684_800_000L,
            "idempotencyKey" to FieldValue.delete(), "cloudId" to FieldValue.delete(),
            "categoryCloudId" to FieldValue.delete(), "receiptImagePath" to FieldValue.delete(),
            "deleteFence" to FieldValue.delete(),
        )
        private const val ORPHAN_PAGES_PER_RUN = 10

        /**
         * Which generation of the orphan sweep has run for an account.
         *
         * Bump when the sweep's behaviour changes and every existing account should run
         * the new one once. Gating on the *presence* of `orphansScannedAt` — which this
         * replaces — has already made a shipped repair permanently unrunnable: the marker
         * was set on every account that had cold-started, so the fix could never fire on
         * the long-lived accounts it was written for. Must stay identical to web's
         * ORPHAN_SCAN_VERSION in expenseRepository.ts.
         */
        const val ORPHAN_SCAN_VERSION = 1L

        /**
         * True when this account has not yet run the current generation of the sweep.
         * A marker with no version predates versioning, so the current sweep has not run.
         */
        internal fun needsOrphanScan(scanVersion: Long?): Boolean =
            scanVersion == null || scanVersion < ORPHAN_SCAN_VERSION
        private const val ALL_EXPENSES_CAP = ALL_EXPENSES_SOFT_CAP
        private const val LISTENER_ERROR = "LISTENER_ERROR"
    }

    // Guards ensureSeeded() so two concurrent callers (e.g. AuthViewModel right after
    // sign-in and MainActivity's post-auth-gateway LaunchedEffect) can't both observe an
    // empty categories collection and both batch-insert the default set.
    private val ensureSeededMutex = Mutex()

    // In-process lock per UID to prevent concurrent replace runs on same device

    /** Which realtime listeners are currently broken. See [markListenerFailed]. */
    private enum class ListenerSource { CATEGORIES, EXPENSES_IN_RANGE, ALL_EXPENSES, RECORD_EXPENSES }

    private val failedListeners = ConcurrentHashMap.newKeySet<ListenerSource>()

    private val _listenerError = MutableStateFlow<String?>(null)
    /**
     * Non-null while at least one Firestore realtime listener is broken, so callers can tell
     * "genuinely empty" apart from "listener broke". Surfaced as an in-tab error empty state
     * on Record / Insights.
     *
     * Tracked per source because a single shared flag cross-contaminated: any listener's
     * successful snapshot cleared an error raised by a *different* listener, so a genuinely
     * broken expense query stopped surfacing as soon as the categories listener ticked.
     */
    val listenerError: StateFlow<String?> = _listenerError.asStateFlow()

    private fun markListenerFailed(source: ListenerSource) {
        failedListeners.add(source)
        _listenerError.value = LISTENER_ERROR
    }

    private fun markListenerHealthy(source: ListenerSource) {
        failedListeners.remove(source)
        _listenerError.value = if (failedListeners.isEmpty()) null else LISTENER_ERROR
    }

    private val truncatedListeners = ConcurrentHashMap.newKeySet<ListenerSource>()

    private val _dataTruncated = MutableStateFlow(false)
    /**
     * True while a capped listener actually hit the row cap.
     *
     * Consumers used to re-derive this as `emittedSize >= ALL_EXPENSES_SOFT_CAP`, which cannot
     * work: the listener queries CAP + 1 rows and trims the emission to CAP, so a genuinely
     * complete result of exactly CAP rows was indistinguishable from a truncated one and
     * raised a false "showing latest N only" banner. Only the listener sees the untrimmed
     * count, so only the listener can report this.
     */
    override val dataTruncated: StateFlow<Boolean> = _dataTruncated.asStateFlow()

    private fun markTruncation(source: ListenerSource, truncated: Boolean) {
        if (truncated) truncatedListeners.add(source) else truncatedListeners.remove(source)
        _dataTruncated.value = truncatedListeners.isNotEmpty()
    }

    /** Bumped by [retryListeners] so snapshot flows tear down and re-subscribe. */
    private val _listenerEpoch = MutableStateFlow(0)

    /** Clears surfaced listener failures and forces expense listeners to re-attach. */
    fun retryListeners() {
        failedListeners.clear()
        _listenerError.value = null
        _listenerEpoch.update { it + 1 }
    }

    private fun uid(): String? = authRepository.currentUserId

    private fun requireVerifiedEmail() {
        val user = authRepository.currentUser ?: throw IllegalStateException("Not signed in")
        if (!user.isEmailVerified) {
            throw IllegalStateException("EMAIL_NOT_VERIFIED")
        }
    }
    /** Restarts the given listener flow whenever the signed-in user or retry epoch changes. */
    @OptIn(ExperimentalCoroutinesApi::class)
    private fun <T> perUserFlow(signedOutValue: T, build: (String) -> Flow<T>): Flow<T> =
        combine(
            authRepository.authState.map { it?.uid }.distinctUntilChanged(),
            _listenerEpoch,
        ) { u, _ -> u }
            .flatMapLatest { u -> if (u == null) flowOf(signedOutValue) else build(u) }

    private fun userCol(uid: String, name: String) = firestore.collection("users").document(uid).collection(name)
    private fun catCol(uid: String) = userCol(uid, FirestorePaths.CATEGORIES_COLLECTION)
    private fun expCol(uid: String) = userCol(uid, FirestorePaths.EXPENSES_COLLECTION)
    private fun metaCol(uid: String) = userCol(uid, FirestorePaths.META_COLLECTION)
    private fun settingsPrefsDoc(uid: String) =
        userCol(uid, FirestorePaths.SETTINGS_COLLECTION).document(FirestorePaths.PREFERENCES_DOC)
    private fun catDoc(uid: String, id: String) = catCol(uid).document(id)
    private fun expDoc(uid: String, id: String) = expCol(uid).document(id)
    private fun dedupeMarkerDoc(uid: String) = metaCol(uid).document(FirestorePaths.DEDUPE_DOC)
    private fun accountDeletionDoc(uid: String) = metaCol(uid).document(FirestorePaths.ACCOUNT_DELETION_DOC)
    private fun restoreOpDoc(uid: String) = metaCol(uid).document(FirestorePaths.RESTORE_OPERATION_DOC)
    private fun snapshotCol(uid: String) = userCol(uid, FirestorePaths.RESTORE_SNAPSHOT_COLLECTION)
    private fun snapshotDoc(uid: String, id: String) = snapshotCol(uid).document(id)

    /** True when wipe finished but Auth delete failed — blocks re-seeding empty accounts. */
    override suspend fun isAccountDeletionPending(): Boolean = isAccountDeletionPending(null)

    override suspend fun isAccountDeletionPending(targetUid: String?): Boolean {
        val u = targetUid ?: uid() ?: return false
        return accountDeletionDoc(u).get().await().getBoolean("pendingDeletion") == true
    }

    /** Firestore rules accept this only with an ID token authenticated in the last five minutes. */
    override suspend fun markAccountDeletionPending(): Result<Unit> = runSuspendCatching {
        val u = uid() ?: throw IllegalStateException("Not signed in")
        accountDeletionDoc(u).set(
            mapOf(
                "pendingDeletion" to true,
                "state" to "deleting",
                "startedAt" to System.currentTimeMillis(),
            ),
        ).await()
    }

    override suspend fun clearAccountLocalState(deletedUid: String): Result<Unit> {
        var firstFailure: Throwable? = null
        runSuspendCatching {
            preferenceManager.clearExpenseJournal(deletedUid)
        }.onFailure { firstFailure = it }
        runSuspendCatching {
            recurringRepository.clearIssuesForOwner(deletedUid)
        }.onFailure { if (firstFailure == null) firstFailure = it }
        runSuspendCatching {
            preferenceManager.clearBackupReminder(deletedUid)
        }.onFailure { if (firstFailure == null) firstFailure = it }
        if (uid() == null) {
            runSuspendCatching {
                com.aus.ausgegeben.notification.ReminderScheduler.cancel(appContext)
                preferenceManager.clearAccountLocalState(retainJournal = true)
            }.onFailure { if (firstFailure == null) firstFailure = it }
        }
        return Result.failure(firstFailure ?: FirestoreStorageRetainedException())
    }

    /**
     * Whether the *server* holds this operation's transaction. The SDK lays this device's
     * unsent writes over a server read, so a row that is only queued here also "exists".
     * That is null: no answer yet, since the server may still accept or refuse it.
     */
    private suspend fun isExpenseOnServer(u: String, operationId: String): Boolean? =
        expDoc(u, expenseDocumentId(operationId)).get(Source.SERVER).await()
            .let { if (it.metadata.hasPendingWrites()) null else it.exists() }

    /**
     * Whether an edit or deletion is in effect on the server; null while a write to that row is
     * queued here. Compares the values, not the revision: a later change to other fields must
     * not make a saved edit look refused. A later change to the same field does, and is then
     * reported as refused or replaced.
     */
    private suspend fun isChangeOnServer(u: String, change: ExpenseChange, content: Expense): Boolean? {
        val row = expDoc(u, change.documentId).get(Source.SERVER).await()
        if (row.metadata.hasPendingWrites()) return null
        val live = row.exists() && row.getBoolean("deleted") != true
        if (change.deleted) return !live
        val wanted = canonicalExpenseFields(content)
        return live && change.fields.all { field ->
            val value = wanted[field]
            val stored = row.get(field)
            if (value is Number) (stored as? Number)?.toDouble() == value.toDouble() else stored == value
        }
    }

    /** A stored transaction by id, or null when it is gone. */
    suspend fun storedExpense(id: String): Expense? {
        val u = uid() ?: return null
        return expDoc(u, id).get().await().takeIf { it.exists() }?.let(::expenseFromDoc)?.takeIf { !it.deleted }
    }

    /**
     * Look for transactions, edits and deletions an earlier process saved offline and the server
     * then refused:
     * the SDK resends its stored queue without telling anyone what the answer was. Suspends
     * until the queue has drained, so with no connection it waits for one.
     */
    suspend fun findRefusedExpenses() {
        val u = uid() ?: return
        firestoreClient.withExpenseWriteLock {
            if (uid() == u) preferenceManager.restoreExpenseJournal(u)
        }
        preferenceManager.findRefusedExpenses(
            u,
            drained = { firestore.waitForPendingWrites().await() },
        ) { entry ->
            suspend fun ask(): Boolean? {
                check(uid() == u) { "AUTH_ACCOUNT_CHANGED" }
                val change = entry.change ?: return isExpenseOnServer(u, entry.operationId)
                return isChangeOnServer(u, change, checkNotNull(entry.content))
            }
            val landed = ask()
            if (landed != false) return@findRefusedExpenses landed
            // Telling someone their entry was not saved needs more than one look right after
            // start, while the SDK is still picking up its stored queue.
            delay(CONFIRM_ABSENT_MS)
            firestore.waitForPendingWrites().await()
            ask()
        }
    }

    suspend fun ensureSeeded() {
        ensureSeededMutex.withLock {
            requireVerifiedEmail()
            val u = uid() ?: return
            // Seeding stays blocked while the marker is set: re-seeding here would dress a
            // half-deleted account up as a working fresh one. The account is therefore
            // unusable — no categories, so nothing can be recorded — until the user either
            // retries deletion successfully.
            // Cache the recovery generation before users start editing the ledger offline.
            val deletionPending = coroutineScope {
                val marker = async { isAccountDeletionPending() }
                readExpenseRestore(u)
                marker.await()
            }
            if (deletionPending) {
                Log.w(TAG, "ensureSeeded skipped: account deletion incomplete")
                return
            }
            // A process may have died between a submission's Firestore write landing and
            // its journal entry being cleared. Reconcile rather than resubmit: this never
            // attempts a write, so it can only ever forget bookkeeping for an operation
            // that already succeeded, never collide with a later, unrelated submission.
            // See DATA-1.
            runSuspendCatching {
                firestoreClient.withExpenseWriteLock {
                    if (uid() != u) return@withExpenseWriteLock
                    preferenceManager.restoreExpenseJournal(u)
                }
                preferenceManager.reconcileExpenseJournal(u) { operationId ->
                    if (uid() != u) throw IllegalStateException("AUTH_ACCOUNT_CHANGED")
                    isExpenseOnServer(u, operationId) == true
                }
            }.onFailure { e -> Log.w(TAG, "pending submission reconciliation failed", e) }
            val marker = dedupeMarkerDoc(u).get().await()
            var snap = catCol(u).get().await()
            if (!snap.isEmpty) {
                // A process may have died after staging a category type or after any
                // expense batch. Resume before dedupe/repair observes mixed types.
                resumeCategoryTypeMigrations(u, snap.documents)
                snap = catCol(u).get().await()
            }
            val strings = localizedContext()
            // Dedupe and the orphan sweep are both full-collection reads — by far the most
            // expensive thing this app does. Each runs at most once per account rather than
            // on every cold start / sign-in, and the sweep is skipped when dedupe just ran it.
            var sweptNow = false
            if (snap.isEmpty) {
                val defaults = listOf(
                    Category(name = strings.getString(R.string.cat_groceries), iconName = "shopping_cart", colorInt = 0xffe86b5a.toInt(), transactionType = "expense", sortOrder = 0),
                    Category(name = strings.getString(R.string.cat_shopping), iconName = "shopping_bag", colorInt = 0xffe8a060.toInt(), transactionType = "expense", sortOrder = 1),
                    Category(name = strings.getString(R.string.cat_dining), iconName = "restaurant", colorInt = 0xffd4849a.toInt(), transactionType = "expense", sortOrder = 2),
                    Category(name = strings.getString(R.string.cat_transport), iconName = "car", colorInt = 0xff6a9fd4.toInt(), transactionType = "expense", sortOrder = 3),
                    Category(name = strings.getString(R.string.cat_bills), iconName = "bolt", colorInt = 0xff9a8fd4.toInt(), transactionType = "expense", sortOrder = 4),
                    Category(name = strings.getString(R.string.cat_subscriptions), iconName = "subscriptions", colorInt = 0xff5ab8aa.toInt(), transactionType = "expense", sortOrder = 5),
                    Category(name = strings.getString(R.string.cat_salary), iconName = "credit_card", colorInt = 0xff5cb88a.toInt(), transactionType = "income", sortOrder = 0),
                    Category(name = strings.getString(R.string.cat_freelance), iconName = "work", colorInt = 0xff6a9fd4.toInt(), transactionType = "income", sortOrder = 1),
                    Category(name = strings.getString(R.string.cat_refunds), iconName = "undo", colorInt = 0xffb8a060.toInt(), transactionType = "income", sortOrder = 2),
                    Category(name = strings.getString(R.string.cat_transfer), iconName = "swap_horiz", colorInt = 0xff8e8e96.toInt(), transactionType = "transfer", sortOrder = 0),
                )
                firestore.runBatch { batch ->
                    defaults.forEach { c ->
                        batch.set(catDoc(u, c.id), categoryPayload(c))
                    }
                }.await()
            } else if (marker.getBoolean("categoriesDeduped") != true) {
                // Manual calls to deduplicateCategories() (the confirmed
                // "Deduplicate categories" action in the manage-categories sheet)
                // bypass this marker entirely since they call the function
                // directly, not through ensureSeeded().
                val dedupeResult = deduplicateCategories()
                if (dedupeResult.isSuccess) {
                    sweptNow = true
                    dedupeMarkerDoc(u).set(
                        mapOf("categoriesDeduped" to true, "ranAt" to System.currentTimeMillis()),
                        SetOptions.merge()
                    ).await()
                } else {
                    Log.w(TAG, "dedupe skipped marker", dedupeResult.exceptionOrNull())
                }
            }
            if (!sweptNow && needsOrphanScan(marker.getLong("orphanScanVersion"))) {
                runSuspendCatching { sweepOrphanedExpenses(u) }
                    .onFailure { e -> Log.w(TAG, "orphan repair failed", e) }
            }
            // Best-effort: marked rows are found again on the next start.
            runSuspendCatching { clearDeletedExpenses(u) }
                .onFailure { e -> Log.w(TAG, "clearing deleted expenses failed", e) }
            // Remove legacy Uncategorized (id "0") so intentional deletes stick — but
            // only once nothing points at it. deleteCategory reassigns linked expenses to
            // this sink, and firestore.rules requires the target category to exist on
            // every expense update, so clearing it while still referenced left those rows
            // permanently uneditable (generic "save failed", no way to recover in-app).
            runSuspendCatching {
                if (catDoc(u, UNCATEGORIZED_ID).get().await().exists() &&
                    expenseDocsForCategory(u, UNCATEGORIZED_ID).isEmpty()
                ) {
                    deleteCategoryInto(u, UNCATEGORIZED_ID, null)
                }
            }
        }
    }

    override suspend fun deduplicateCategories(): Result<List<String>> = runSuspendCatching {
        requireVerifiedEmail()
        val u = uid() ?: throw IllegalStateException("Not signed in")
        
        // SECURE: Fetch ALL categories directly (no orderBy) to catch docs missing sortOrder
        val allSnap = catCol(u).get().await()
        val categories = allSnap.documents.mapNotNull { categoryFromDoc(it) }
            .filter { it.id != UNCATEGORIZED_ID }
        val usedByRecurring = allSnap.documents
            .filter { (it.getLong("recurringTemplateCount") ?: 0L) > 0L }
            .mapTo(mutableSetOf()) { it.id }
        val blocked = mutableSetOf<String>()
        
        val groups = categories.groupBy { it.name.lowercase(Locale.ROOT).trim() to it.transactionType }
        
        groups.filter { it.value.size > 1 }.forEach { (_, group) ->
            // A recurring item keeps its category, so the one it uses survives (DATA-001).
            val master = CategoryDedupe.pickMaster(group.filter { it.id in usedByRecurring }.ifEmpty { group })
            val duplicates = group.filter { it.id != master.id }

            duplicates.forEach { dup ->
                try {
                    deleteCategoryInto(u, dup.id, master.id, keepBudget = true)
                } catch (e: IllegalStateException) {
                    if (e.message != "CATEGORY_HAS_RECURRING") throw e
                    blocked += master.name
                }
            }
        }
        
        // Repair missing sortOrder fields on remaining categories
        val remaining = catCol(u).get().await()
        remaining.documents.forEachIndexed { index, doc ->
            if (!doc.contains("sortOrder")) {
                doc.reference.update("sortOrder", index).await()
            }
        }

        // Dedupe's own TOCTOU window can orphan an expense, and this is the user's
        // "repair my categories" action — so sweep here rather than on every launch.
        sweepOrphanedExpenses(u)
        blocked.toList()
    }

    /**
     * Repair bounded document-ID-ordered pages, durably advancing after each page.
     * Transient/quota failures retain the last cursor and never publish the terminal
     * version, so later launches resume instead of permanently skipping old rows.
     * [deleteCategory] and [deduplicateCategories] already reassign their own expenses
     * before dropping a category, which leaves this sweep to catch only rows stranded
     * by an interrupted delete — a one-time pass, plus the manual "Deduplicate
     * categories" action, covers that.
     */
    private suspend fun sweepOrphanedExpenses(u: String) {
        val markerRef = dedupeMarkerDoc(u)
        val initial = markerRef.get().await()
        var cursor = if (initial.getLong("orphanRepairTargetVersion") == ORPHAN_SCAN_VERSION) {
            initial.getString("orphanRepairCursorId")
        } else null

        repeat(ORPHAN_PAGES_PER_RUN) {
            val expectedCursor = cursor
            val result = repairOrphanPage(u, cursor)
            val advanced = firestore.runTransaction { transaction ->
                val latest = transaction.get(markerRef)
                val sameGeneration = latest.getLong("orphanRepairTargetVersion") == ORPHAN_SCAN_VERSION
                val latestCursor = if (sameGeneration) latest.getString("orphanRepairCursorId") else null
                if (latestCursor != expectedCursor) return@runTransaction false
                val priorUnfixable = if (sameGeneration) {
                    latest.getLong("orphanRepairUnfixable") ?: 0L
                } else 0L
                val totalUnfixable = priorUnfixable + result.unfixable
                val update = if (result.complete) {
                    mapOf(
                        "orphansScannedAt" to System.currentTimeMillis(),
                        "orphanScanVersion" to ORPHAN_SCAN_VERSION,
                        "orphanRepairState" to if (totalUnfixable > 0) "complete_with_errors" else "complete",
                        "orphanRepairUnfixable" to totalUnfixable,
                        "orphanRepairUpdatedAt" to System.currentTimeMillis(),
                        "orphanRepairCursorId" to FieldValue.delete(),
                        "orphanRepairTargetVersion" to FieldValue.delete(),
                        "orphanRepairScanTruncated" to FieldValue.delete(),
                    )
                } else {
                    mapOf(
                        "orphanRepairState" to "running",
                        "orphanRepairCursorId" to requireNotNull(result.nextCursor),
                        "orphanRepairTargetVersion" to ORPHAN_SCAN_VERSION,
                        "orphanRepairUnfixable" to totalUnfixable,
                        "orphanRepairUpdatedAt" to System.currentTimeMillis(),
                        "orphanRepairScanTruncated" to FieldValue.delete(),
                    )
                }
                transaction.set(markerRef, update, SetOptions.merge())
                true
            }.await()
            if (!advanced || result.complete) return
            cursor = result.nextCursor
        }
    }

    // ── Categories ──

    override val allCategories: Flow<List<Category>> = perUserFlow(emptyList()) { u ->
        callbackFlow {
            val sub = catCol(u).orderBy("sortOrder").addSnapshotListener { snap, error ->
                if (error != null) {
                    Log.w(TAG, "categories listener error", error)
                    markListenerFailed(ListenerSource.CATEGORIES)
                }
                if (snap != null) {
                    markListenerHealthy(ListenerSource.CATEGORIES)
                    trySend(snap.documents.mapNotNull { doc -> categoryFromDoc(doc) })
                }
            }
            // Detached listeners must not keep the banner up for a query nobody is running.
            awaitClose {
                sub.remove()
                markListenerHealthy(ListenerSource.CATEGORIES)
            }
        }
    }

    override suspend fun insertCategory(category: Category): Result<String> = runSuspendCatching {
        requireVerifiedEmail()
        val u = uid() ?: throw IllegalStateException("Not signed in")
        val sanitized = com.aus.ausgegeben.util.CategoryValidator.sanitize(category.name)
        if (!com.aus.ausgegeben.util.CategoryValidator.isValid(sanitized)) {
            throw IllegalArgumentException("Invalid category name")
        }
        val id = UUID.randomUUID().toString()
        val c = category.copy(
            id = id,
            name = sanitized
        )
        catDoc(u, id).set(categoryPayload(c)).await()
        id
    }

    override suspend fun updateCategory(category: Category): Result<Unit> = runSuspendCatching {
        requireVerifiedEmail()
        val u = uid() ?: throw IllegalStateException("Not signed in")
        val sanitized = com.aus.ausgegeben.util.CategoryValidator.sanitize(category.name)
        if (!com.aus.ausgegeben.util.CategoryValidator.isValid(sanitized)) {
            throw IllegalArgumentException("Invalid category name")
        }
        val desired = category.copy(name = sanitized)
        val ref = catDoc(u, category.id)
        val snapshot = ref.get().await()
        if (snapshot.getBoolean("deleted") == true) throw IllegalStateException("CATEGORY_NOT_FOUND")
        val persisted = categoryFromDoc(snapshot)
            ?: throw IllegalStateException("CATEGORY_NOT_FOUND")
        check(desired.transactionType == persisted.transactionType || (snapshot.getLong("recurringTemplateCount") ?: 0) == 0L) { "CATEGORY_HAS_RECURRING" }
        val pendingType = persisted.pendingTransactionType
            .takeIf { persisted.migrationState == CATEGORY_MIGRATION_STATE }

        when {
            pendingType != null -> {
                if (desired.transactionType != persisted.transactionType &&
                    desired.transactionType != pendingType
                ) {
                    throw IllegalStateException("CATEGORY_TYPE_MIGRATION_IN_PROGRESS")
                }
                migrateCategoryType(u, desired, persisted.transactionType, pendingType)
            }
            desired.transactionType != persisted.transactionType ->
                migrateCategoryType(u, desired, persisted.transactionType, desired.transactionType)
            else -> ref.update(categoryPayload(desired, storedRevision(snapshot))).await()
        }
    }

    private suspend fun resumeCategoryTypeMigrations(
        u: String,
        documents: List<DocumentSnapshot>,
    ) {
        documents.mapNotNull(::categoryFromDoc)
            .filter { it.migrationState == CATEGORY_MIGRATION_STATE && it.pendingTransactionType != null }
            .forEach { category ->
                migrateCategoryType(
                    u = u,
                    desired = category,
                    currentType = category.transactionType,
                    targetType = requireNotNull(category.pendingTransactionType),
                )
            }
    }

    /**
     * Stage an old+target category shape accepted by rules, migrate every expense in
     * restartable chunks, then publish the target and remove the marker. A failure at
     * any point leaves enough state for ensureSeeded() or the next edit to resume.
     */
    private suspend fun migrateCategoryType(
        u: String,
        desired: Category,
        currentType: String,
        targetType: String,
    ) {
        require(targetType in setOf("expense", "income", "transfer"))
        require(targetType != currentType)
        val ref = catDoc(u, desired.id)
        val staged = desired.copy(
            transactionType = currentType,
            migrationState = CATEGORY_MIGRATION_STATE,
            pendingTransactionType = targetType,
        )
        // Serialize competing devices. A stale client may join the same migration,
        // but it cannot replace it with a different target or stage from an old type.
        firestore.runTransaction { transaction ->
            val snap = transaction.get(ref)
            val latest = categoryFromDoc(snap)
                ?: throw IllegalStateException("CATEGORY_NOT_FOUND")
            check((snap.getLong("recurringTemplateCount") ?: 0L) == 0L) { "CATEGORY_HAS_RECURRING" }
            val latestTarget = latest.pendingTransactionType
                .takeIf { latest.migrationState == CATEGORY_MIGRATION_STATE }
            when {
                latestTarget == targetType && latest.transactionType == currentType ->
                    transaction.set(ref, categoryPayload(staged, storedRevision(snap)), SetOptions.merge())
                latestTarget != null ->
                    throw IllegalStateException("CATEGORY_TYPE_MIGRATION_IN_PROGRESS")
                latest.transactionType == currentType ->
                    transaction.set(ref, categoryPayload(staged, storedRevision(snap)), SetOptions.merge())
                latest.transactionType == targetType -> return@runTransaction false
                else -> throw IllegalStateException("CATEGORY_TYPE_CHANGED")
            }
            true
        }.await().let { stagedOrActive ->
            if (!stagedOrActive) return
        }

        updateExpenseTypesForCategory(desired.id, targetType).getOrThrow()

        // Authoritative server re-verification (AUS-A05): confirm no linked row still
        // holds the old transactionType before publishing the migrated category type.
        val remainingOldType = expenseDocsForCategory(u, desired.id)
            .count { it.getString("transactionType") != targetType }
        if (remainingOldType > 0) {
            throw IllegalStateException("CATEGORY_TYPE_MIGRATION_INCOMPLETE:$remainingOldType")
        }

        val finalized = categoryPayload(
            desired.copy(
                transactionType = targetType,
                migrationState = null,
                pendingTransactionType = null,
            ),
        ).toMutableMap()
        finalized["migrationState"] = FieldValue.delete()
        finalized["pendingTransactionType"] = FieldValue.delete()
        firestore.runTransaction { transaction ->
            val snap = transaction.get(ref)
            val latest = categoryFromDoc(snap)
                ?: throw IllegalStateException("CATEGORY_NOT_FOUND")
            finalized["updatedAt"] = maxOf(System.currentTimeMillis(), storedRevision(snap))
            if (latest.migrationState == CATEGORY_MIGRATION_STATE &&
                latest.pendingTransactionType == targetType &&
                latest.transactionType == currentType
            ) {
                if (targetType != "expense") transaction.delete(budgetCol(u).document(desired.id))
                transaction.set(ref, finalized, SetOptions.merge())
            } else if (latest.migrationState != CATEGORY_MIGRATION_STATE &&
                latest.transactionType != targetType
            ) {
                throw IllegalStateException("CATEGORY_TYPE_CHANGED")
            }
        }.await()
    }

    /**
     * Used by moveCategory: a reorder touches every category in a type at once
     * (renumbering sequentially), and writing those one at a time left a window
     * where a failure partway through could leave the type half-renumbered — a
     * worse state than either the old or new order. A batch commits all writes
     * together or none of them.
     */
    override suspend fun updateCategoriesBatch(categories: List<Category>): Result<Unit> = runSuspendCatching {
        if (categories.isEmpty()) return@runSuspendCatching
        requireVerifiedEmail()
        val u = uid() ?: throw IllegalStateException("Not signed in")
        val prepared = categories.map { category ->
            val sanitized = com.aus.ausgegeben.util.CategoryValidator.sanitize(category.name)
            category.copy(name = sanitized.ifBlank { category.name.trim().take(80) })
        }
        // The batch is all-or-nothing by design, so screen for rows the rules will refuse
        // before committing. Without this a single legacy category with a blank name or
        // icon failed the whole commit, and every reorder in that type failed forever
        // behind a generic message that named nothing.
        val unwritable = prepared.filterNot { c ->
            com.aus.ausgegeben.util.CategoryValidator.isRulesWritable(
                name = c.name,
                iconName = c.iconName,
                colorInt = c.colorInt,
                transactionType = c.transactionType,
                sortOrder = c.sortOrder,
            )
        }
        if (unwritable.isNotEmpty()) {
            throw UnwritableCategoryException(
                unwritable.joinToString(", ") { it.name.trim().ifBlank { it.id } },
            )
        }
        val revisions = catCol(u).get().await().documents.associate { it.id to storedRevision(it) }
        firestore.runBatch { batch ->
            prepared.forEach { c ->
                batch.update(catDoc(u, c.id), categoryPayload(c, revisions[c.id] ?: 0L))
            }
        }.await()
    }

    override suspend fun deleteCategory(category: Category): Result<Unit> = runSuspendCatching {
        requireVerifiedEmail()
        val u = uid() ?: throw IllegalStateException("Not signed in")
        deleteCategoryInto(
            u,
            category.id,
            if (category.id == UNCATEGORIZED_ID) null else UNCATEGORIZED_ID,
        )
    }

    // ── Expenses ──

    private suspend fun applyBudgetCollection(
        u: String,
        budgets: List<com.aus.ausgegeben.data.entity.CategoryBudget>,
        replace: Boolean,
        fenceUpdate: (() -> Map<String, Any>)? = null,
    ) {
        check(uid() == u) { "AUTH_ACCOUNT_CHANGED" }
        if (replace) {
            val ids = budgets.map { it.categoryId }.toSet()
            for (budget in getCategoryBudgets(u).filter { it.categoryId !in ids }) {
                check(uid() == u) { "AUTH_ACCOUNT_CHANGED" }
                commitCategoryBudget(u, budget.categoryId, null, null, checkRevision = false, fenceUpdate = fenceUpdate)
            }
        }
        for (budget in budgets) {
            commitCategoryBudget(u, budget.categoryId, budget, null, checkRevision = false, fenceUpdate = fenceUpdate)
        }
    }

    private suspend fun applyRecurringCollection(
        u: String,
        section: RecurringBackupSection,
        replace: Boolean,
        fenceUpdate: (() -> Map<String, Any>)? = null,
        deleteExtraReceipts: Boolean = false,
    ) {
        check(uid() == u) { "AUTH_ACCOUNT_CHANGED" }
        if (replace) {
            val current = recurringRepository.getAll(u)
            val desired = section.templates.map { it.id }.toSet()
            for (t in current) {
                if (t.id !in desired) {
                    check(uid() == u) { "AUTH_ACCOUNT_CHANGED" }
                    recurringRepository.restoreTemplate(u, null, t.id, fenceUpdate)
                }
            }
        }
        for (t in section.templates) {
            check(uid() == u) { "AUTH_ACCOUNT_CHANGED" }
            recurringRepository.restoreTemplate(u, t, t.id, fenceUpdate)
        }
        // The ledger is fenced, so both operations can use the same server view.
        val sealedReceipts = if (deleteExtraReceipts && fenceUpdate != null) recurringRepository.getReceipts(u) else null
        recurringRepository.restoreReceipts(u, section.receipts, fenceUpdate, sealedReceipts)
        if (deleteExtraReceipts && fenceUpdate != null) {
            recurringRepository.deleteExtraReceipts(
                u,
                section.receipts.map { it.id }.toSet(),
                fenceUpdate,
                sealedReceipts,
            )
        }
    }

    /**
     * Every live expense, paged from the server, for a backup (web getAllExpensesForBackup
     * parity). The backup used to read [allExpenses], which stops at the 5,000-row soft
     * cap and whose first emission can come from the local cache, so a backup taken
     * on a large or freshly started account could silently miss rows, and a later
     * replace restore from that file would delete them.
     */
    suspend fun getAllExpensesForBackup(u: String, pageSize: Long = 1_000L): List<Expense> {
        check(uid() == u) { "AUTH_ACCOUNT_CHANGED" }
        val all = mutableListOf<Expense>()
        var last: DocumentSnapshot? = null
        while (true) {
            var query = expCol(u).orderBy(FieldPath.documentId())
            if (last != null) query = query.startAfter(last)
            val snap = query.limit(pageSize).get(Source.SERVER).await()
            check(uid() == u) { "AUTH_ACCOUNT_CHANGED" }
            check(!snap.metadata.hasPendingWrites()) { "EXPENSE_EXPORT_PENDING_WRITES" }
            if (snap.isEmpty) break
            for (doc in snap.documents) {
                if (doc.get("deleted") == true) continue
                val expense = expenseFromDoc(doc) ?: error("EXPENSE_EXPORT_UNSUPPORTED: ${doc.id}")
                all.add(expense)
            }
            if (snap.size() < pageSize) break
            last = snap.documents.last()
        }
        return all
    }

    /** Categories for a backup, read from the server rather than the listener's first emission. */
    suspend fun getCategoriesForBackup(u: String): List<Category> {
        check(uid() == u) { "AUTH_ACCOUNT_CHANGED" }
        val snap = catCol(u).get(Source.SERVER).await()
        check(uid() == u) { "AUTH_ACCOUNT_CHANGED" }
        check(!snap.metadata.hasPendingWrites()) { "CATEGORY_EXPORT_PENDING_WRITES" }
        return snap.documents.map { categoryFromDoc(it) ?: error("CATEGORY_EXPORT_UNSUPPORTED: ${it.id}") }
    }

    suspend fun getExpensesForCsv(u: String): Pair<List<Expense>, Boolean> {
        check(uid() == u) { "AUTH_ACCOUNT_CHANGED" }
        val snap = expCol(u).orderBy("dateMillis", Query.Direction.DESCENDING)
            .limit(ALL_EXPENSES_CAP + 1).get(Source.SERVER).await()
        check(uid() == u) { "AUTH_ACCOUNT_CHANGED" }
        check(!snap.metadata.hasPendingWrites()) { "EXPENSE_EXPORT_PENDING_WRITES" }
        val rows = snap.documents.take(ALL_EXPENSES_CAP.toInt()).mapNotNull { expenseFromDoc(it)?.takeUnless(Expense::deleted) }
        return rows to (snap.size() > ALL_EXPENSES_CAP.toInt())
    }

    suspend fun getRecurringBackupSection(u: String): RecurringBackupSection {
        check(uid() == u) { "AUTH_ACCOUNT_CHANGED" }
        return RecurringBackupSection(
            templates = recurringRepository.getAll(u, forBackup = true),
            receipts = recurringRepository.getReceipts(u, forBackup = true),
        )
    }

    data class BudgetSnapshot(
        val budgets: List<com.aus.ausgegeben.data.entity.CategoryBudget> = emptyList(),
        val incomplete: Boolean = true,
        val error: Boolean = false,
    )
    private fun budgetCol(u: String) = userCol(u, FirestorePaths.CATEGORY_BUDGETS_COLLECTION)
    private fun budgetFromDoc(d: com.google.firebase.firestore.DocumentSnapshot) = com.aus.ausgegeben.data.entity.CategoryBudget(
        d.id, d.getDouble("monthlyLimit") ?: 0.0,
        (d.getLong("warningThresholdPercent") ?: 80).toInt(), d.getLong("updatedAt") ?: 0,
    )
    suspend fun getCategoryBudgets(u: String, forBackup: Boolean = false): List<com.aus.ausgegeben.data.entity.CategoryBudget> {
        check(uid() == u) { "AUTH_ACCOUNT_CHANGED" }
        val snapshot = budgetCol(u).get(Source.SERVER).await()
        check(uid() == u) { "AUTH_ACCOUNT_CHANGED" }
        check(!forBackup || !snapshot.metadata.hasPendingWrites()) { "BUDGET_EXPORT_PENDING_WRITES" }
        return snapshot.documents.map(::budgetFromDoc)
    }
    override val categoryBudgets: Flow<BudgetSnapshot> = perUserFlow(BudgetSnapshot()) { u ->
        callbackFlow {
            val active = java.util.concurrent.atomic.AtomicBoolean(true)
            val sub = budgetCol(u).addSnapshotListener(com.google.firebase.firestore.MetadataChanges.INCLUDE) { snap, error ->
                if (active.get() && uid() == u) {
                    trySend(if (snap != null) BudgetSnapshot(snap.documents.map(::budgetFromDoc), snap.metadata.isFromCache || snap.metadata.hasPendingWrites())
                        else BudgetSnapshot(error = error != null))
                }
            }
            awaitClose { active.set(false); sub.remove() }
        }
    }
    suspend fun saveCategoryBudget(
        u: String, categoryId: String,
        budget: com.aus.ausgegeben.data.entity.CategoryBudget?, expectedAt: Long?,
    ): Result<Unit> = runSuspendCatching {
        requireVerifiedEmail()
        commitCategoryBudget(u, categoryId, budget, expectedAt, checkRevision = true)
    }

    private suspend fun commitCategoryBudget(
        u: String, categoryId: String,
        budget: com.aus.ausgegeben.data.entity.CategoryBudget?, expectedAt: Long?, checkRevision: Boolean,
        fenceUpdate: (() -> Map<String, Any>)? = null,
        extraWrite: ((com.google.firebase.firestore.Transaction) -> Unit)? = null,
    ) {
        check(uid() == u) { "AUTH_ACCOUNT_CHANGED" }
        require(budget == null || (budget.valid() && budget.categoryId == categoryId)) { "INVALID_BUDGET" }
        val ref = budgetCol(u).document(categoryId)
        ref.get(Source.SERVER).await() // Never queue offline edits, including restore removals.
        firestore.runTransaction { tx ->
            check(uid() == u) { "AUTH_ACCOUNT_CHANGED" }
            val old = tx.get(ref)
            val revision = old.getLong("updatedAt")
            if (checkRevision) check(revision == expectedAt) { "BUDGET_CONFLICT" }
            if (budget == null) tx.delete(ref)
            else tx.set(ref, budget.copy(updatedAt = maxOf(System.currentTimeMillis(), (revision ?: 0) + 1)).payload())
            fenceUpdate?.let { tx.update(restoreOpDoc(u), it()) }
            extraWrite?.invoke(tx)
            Unit
        }.await()
    }

    override fun getExpensesInRange(startMillis: Long, endMillis: Long): Flow<List<Expense>> =
        perUserFlow(emptyList()) { u ->
            callbackFlow {
                val q = expCol(u)
                    .whereGreaterThanOrEqualTo("dateMillis", startMillis)
                    .whereLessThan("dateMillis", endMillis)
                    .orderBy("dateMillis", Query.Direction.DESCENDING)
                val sub = q.addSnapshotListener { snap, error ->
                    if (error != null) {
                        Log.w(TAG, "expenses-in-range listener error", error)
                        markListenerFailed(ListenerSource.EXPENSES_IN_RANGE)
                    }
                    if (snap != null) {
                        markListenerHealthy(ListenerSource.EXPENSES_IN_RANGE)
                        trySend(snap.documents.mapNotNull { doc ->
                            expenseFromDoc(doc)?.takeIf { !it.deleted }
                        })
                    }
                }
                awaitClose {
                    sub.remove()
                    markListenerHealthy(ListenerSource.EXPENSES_IN_RANGE)
                }
            }
        }

    /**
     * [idempotencyKey] makes a retried save collapse onto one transaction instead of
     * creating a second. The caller mints it once per compose session and reuses it
     * across retries, matching the web client so both write the same field.
     *
     * AddExpenseViewModel's in-memory `isSaving` flag already blocks a double tap, but
     * it dies with the process: a save interrupted by a crash, a low-memory kill, or
     * an offline write replayed after restart had nothing stopping it from landing
     * twice. The key survives all three because it is stored on the document.
     */
    override suspend fun insertExpense(expense: Expense, idempotencyKey: String?): Result<String> =
        insertExpenseScoped(expense, idempotencyKey, null)

    override suspend fun insertExpenseForAccount(
        expense: Expense,
        idempotencyKey: String,
        expectedUid: String?,
        onQueued: suspend () -> Unit,
    ): Result<String> = insertExpenseScoped(expense, idempotencyKey, expectedUid, onQueued)

    /**
     * Wait for a write's server acknowledgement, but only up to [graceMs].
     *
     * The SDK applies a write to the persistent local cache immediately and completes its
     * Task only when the server confirms it, so with no connection `await()` never returns
     * and Save spun forever over an entry that was already safe on disk. Past the grace
     * period the write stays queued (and syncs on reconnect, even after a restart) and this
     * returns. A failure inside the grace period still throws, so online errors stay visible;
     * a later one is logged — the SDK has already rolled the entry back out of the local view.
     * Returns whether the server has confirmed the write.
     */
    private val _queuedWriteFailed = kotlinx.coroutines.flow.MutableSharedFlow<String>(extraBufferCapacity = 4)
    /** Emits when a queued offline write is later rejected by the server on reconnect. */
    val queuedWriteFailed: kotlinx.coroutines.flow.SharedFlow<String> = _queuedWriteFailed

    private suspend fun Task<Void>.awaitOrQueue(graceMs: Long = QUEUED_WRITE_GRACE_MS): Boolean {
        val acknowledged = withTimeoutOrNull(graceMs) { await(); true } ?: false
        if (!acknowledged) {
            addOnFailureListener { e ->
                Log.w(TAG, "queued write rejected by the server", e)
                _queuedWriteFailed.tryEmit(e.message ?: "SYNC_WRITE_REJECTED")
            }
        }
        return acknowledged
    }

    private val journalScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    /** Resolve a queued write's journal entry when the server answers in this process. */
    private fun Task<Void>.followQueuedExpense(operationId: String) {
        addOnCompleteListener { answer ->
            journalScope.launch {
                runSuspendCatching {
                    if (answer.isSuccessful) preferenceManager.completeExpenseSubmission(operationId)
                    else preferenceManager.markExpenseRefused(operationId)
                }.onFailure { e -> Log.w(TAG, "could not update expense submission journal", e) }
            }
        }
    }

    /**
     * Writes an edit or deletion, keeping what it changed until the server has answered: refused
     * after a restart, it would otherwise be undone with no one left to hear of it. [content] is
     * the transaction as the user now sees it.
     */
    private suspend fun writeExpenseChange(
        owner: String,
        change: ExpenseChange,
        content: Expense,
        submit: () -> Task<Void>,
    ) {
        val operationId = preferenceManager.beginExpenseChange(owner, change, content)
        try {
            val write: Task<Void>
            val acknowledged: Boolean
            try {
                write = submitExpenseWrite(owner, submit)
                acknowledged = write.awaitOrQueue()
            } catch (cancelled: CancellationException) {
                throw cancelled // The write may still go out; the next check decides.
            } catch (e: Exception) {
                runSuspendCatching { preferenceManager.completeExpenseSubmission(operationId) }
                throw e
            }
            runSuspendCatching {
                preferenceManager.supersedeExpenseChanges(operationId, change)
                if (acknowledged) preferenceManager.completeExpenseSubmission(operationId)
            }.onFailure { e -> Log.w(TAG, "could not update expense submission journal", e) }
            if (!acknowledged) write.followQueuedExpense(operationId)
        } finally {
            preferenceManager.endExpenseSave(operationId)
        }
    }

    private suspend fun <T> submitExpenseWrite(expectedUid: String, submit: () -> Task<T>): Task<T> =
        firestoreClient.withExpenseWriteLock {
            check(uid() == expectedUid) { "AUTH_ACCOUNT_CHANGED" }
            submit()
        }

    private suspend fun readExpenseRestore(uid: String, source: Source = Source.DEFAULT): DocumentSnapshot? = try {
        restoreOpDoc(uid).get(source).await()
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Exception) {
        null // A missing offline cache entry is provisional until the Rules check replay.
    }

    private fun isActiveExpenseRestore(snapshot: DocumentSnapshot?): Boolean {
        val phase = snapshot?.getString("phase") ?: return false
        if (phase == "COMPLETED" || phase == "ROLLED_BACK") return false
        if (snapshot.get("snapshotMeta") != null || snapshot.get("captureCheckpoint") != null) return true
        if (phase !in listOf("PREPARING", "SNAPSHOT_READY", "APPLYING", "VERIFYING", "ROLLING_BACK")) return false
        val expiresAt = snapshot.getLong("progress.leaseExpiresAt") ?: 0L
        return expiresAt <= 0L || expiresAt >= System.currentTimeMillis()
    }

    private suspend fun insertExpenseScoped(
        expense: Expense,
        idempotencyKey: String?,
        expectedUid: String?,
        onQueued: suspend () -> Unit = {},
    ): Result<String> = try {
        submitExpense(expense, idempotencyKey, expectedUid, onQueued)
    } finally {
        idempotencyKey?.let(preferenceManager::endExpenseSave)
    }

    private suspend fun submitExpense(
        expense: Expense,
        idempotencyKey: String?,
        expectedUid: String?,
        onQueued: suspend () -> Unit,
    ): Result<String> = runSuspendCatching {
        val u = uid() ?: throw IllegalStateException("Not signed in")
        check(expectedUid == null || u == expectedUid) { "AUTH_ACCOUNT_CHANGED" }
        requireVerifiedEmail()
        // With no network, every server read or transaction below only delays the durable
        // local write, and a process killed in that window loses the entry (web parity).
        val offline = ConnectivityObserver.isKnownOffline(appContext)
        val source = if (offline) Source.CACHE else Source.DEFAULT
        val operation = readExpenseRestore(u, source)
        if (isActiveExpenseRestore(operation)) {
            throw IllegalStateException("ACCOUNT_RESTORE_IN_PROGRESS")
        }
        val writeFence = expenseWriteFence(expenseRecoveryGeneration(operation))
        if (idempotencyKey != null) {
            // Historical releases used random ids. Return an existing legacy row before
            // deriving the modern identity so an upgrade does not duplicate history.
            val existing = try {
                expCol(u)
                    .whereEqualTo("idempotencyKey", idempotencyKey)
                    .limit(1)
                    .get(source)
                    .await()
            } catch (_: Exception) { null }
            existing?.documents?.firstOrNull()?.let { return@runSuspendCatching it.id }

            val id = expenseDocumentId(idempotencyKey)
            val e = expense.copy(
                id = id,
                amount = roundAmount(expense.amount),
                note = expense.note.trim().take(2000),
            )
            val ref = expDoc(u, id)
            // The raw legacy-lookup field is rules-bounded; deterministic identity is
            // fixed-size and therefore still supports arbitrarily long caller keys.
            val payload = expensePayload(e, idempotencyKey.takeIf { it.length < 128 }) + ("writeFence" to writeFence)

            // Cache-first lookup to allow offline idempotent insertion
            val cached = try { ref.get(Source.CACHE).await() } catch (_: Exception) { null }
            if (cached != null && cached.exists()) {
                if (cached.metadata.hasPendingWrites()) onQueued()
                return@runSuspendCatching id
            }

            suspend fun queue(graceMs: Long) {
                val write = submitExpenseWrite(u) { ref.set(payload) }
                if (write.awaitOrQueue(graceMs)) return
                onQueued()
                write.followQueuedExpense(idempotencyKey)
            }

            if (offline) {
                queue(0L)
                return@runSuspendCatching id
            }

            try {
                submitExpenseWrite(u) {
                    firestore.runTransaction { transaction ->
                        val deterministic = transaction.get(ref)
                        if (!deterministic.exists()) transaction.set(ref, payload)
                        id
                    }
                }.await()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (txEx: Exception) {
                val fsCode = (txEx as? FirebaseFirestoreException)?.code
                val transient = fsCode == FirebaseFirestoreException.Code.UNAVAILABLE ||
                    fsCode == FirebaseFirestoreException.Code.DEADLINE_EXCEEDED
                if (!transient) throw txEx
                // If transaction fails due to offline/transient connectivity, fall back to setDoc check-and-set
                val existingDoc = try { ref.get().await() } catch (c: CancellationException) { throw c } catch (_: Exception) { null }
                if (existingDoc == null || !existingDoc.exists()) {
                    val unreachable = fsCode == FirebaseFirestoreException.Code.UNAVAILABLE
                    queue(if (unreachable) 0L else QUEUED_WRITE_GRACE_MS)
                }
            }
            return@runSuspendCatching id
        }
        // Always mint a new id on insert so a crafted/stale id cannot overwrite history.
        val id = UUID.randomUUID().toString()
        val e = expense.copy(
            id = id,
            amount = roundAmount(expense.amount),
            note = expense.note.trim().take(2000)
        )
        val payload = expensePayload(e, idempotencyKey) + ("writeFence" to writeFence)
        submitExpenseWrite(u) { expDoc(u, id).set(payload) }.awaitOrQueue()
        id
    }

    override suspend fun updateExpense(expense: Expense, original: Expense?): Result<Unit> =
        updateExpenseForAccount(expense, original, null)

    override suspend fun updateExpenseForAccount(expense: Expense, original: Expense?, expectedUid: String?): Result<Unit> = runSuspendCatching {
        val u = uid() ?: throw IllegalStateException("Not signed in")
        check(expectedUid == null || u == expectedUid) { "AUTH_ACCOUNT_CHANGED" }
        requireVerifiedEmail()
        val operation = readExpenseRestore(u)
        if (isActiveExpenseRestore(operation)) {
            throw IllegalStateException("ACCOUNT_RESTORE_IN_PROGRESS")
        }
        val snap = expDoc(u, expense.id).get().await()
        if (!snap.exists() || snap.getBoolean("deleted") == true) throw IllegalStateException("EXPENSE_NOT_FOUND")
        val patch = expenseUpdatePatch(
            edited = canonicalExpenseFields(expense),
            original = original?.let(::canonicalExpenseFields),
            stored = snap.data.orEmpty(),
        )
        // Nothing changed: no write, so no new revision and the row keeps its key.
        if (patch.isEmpty()) return@runSuspendCatching
        val payload = patch.toMutableMap()
        val storedUpdatedAt = snap.getLong("updatedAt") ?: 0L
        payload["updatedAt"] = maxOf(System.currentTimeMillis(), storedUpdatedAt)
        payload["idempotencyKey"] = FieldValue.delete()
        payload["writeFence"] = expenseWriteFence(expenseRecoveryGeneration(operation))
        try {
            writeExpenseChange(u, ExpenseChange(expense.id, fields = patch.keys.toSet()), expense) {
                expDoc(u, expense.id).update(payload)
            }
        } catch (e: FirebaseFirestoreException) {
            if (e.code == FirebaseFirestoreException.Code.NOT_FOUND) {
                throw IllegalStateException("EXPENSE_NOT_FOUND", e)
            }
            throw e
        }
    }

    override suspend fun deleteExpense(expense: Expense): Result<Unit> = deleteExpenseScoped(expense.id, null)

    override suspend fun deleteRecordExpense(expense: Expense, expectedUid: String): Result<Unit> =
        deleteExpenseScoped(expense.id, expectedUid)

    private suspend fun deleteExpenseScoped(id: String, expectedUid: String?): Result<Unit> = runSuspendCatching {
        val uid = uid() ?: throw IllegalStateException("Not signed in")
        check(expectedUid == null || uid == expectedUid) { "AUTH_ACCOUNT_CHANGED" }
        requireVerifiedEmail()
        val operation = readExpenseRestore(uid)
        check(!isActiveExpenseRestore(operation)) { "ACCOUNT_RESTORE_IN_PROGRESS" }
        val ref = expDoc(uid, id)
        val snapshot = ref.get().await()
        if (!snapshot.exists() || snapshot.getBoolean("deleted") == true) return@runSuspendCatching
        val generation = expenseRecoveryGeneration(operation)
        val content = expenseFromDoc(snapshot) ?: Expense(id, 0.0, 0L, "", "")
        writeExpenseChange(uid, ExpenseChange(id, deleted = true), content) {
            ref.update(mapOf(
                "deleted" to true,
                "deleteFence" to mapOf("generation" to generation, "revision" to snapshot.get("updatedAt")),
            ))
        }
    }

    override suspend fun duplicateRecordExpense(expense: Expense, expectedUid: String): Result<Unit> =
        insertCopy(expense, expectedUid)

    override suspend fun duplicateExpense(expense: Expense): Result<Unit> = insertCopy(expense, uid())

    /** A copy goes through the journal like any new transaction, so a refused one is kept. */
    private suspend fun insertCopy(expense: Expense, owner: String?): Result<Unit> = runSuspendCatching {
        checkNotNull(owner) { "Not signed in" }
        check(uid() == owner) { "AUTH_ACCOUNT_CHANGED" }
        val copy = expense.copy(id = "", dateMillis = System.currentTimeMillis())
        val operationId = preferenceManager.beginExpenseSubmission(owner, copy)
        var queued = false
        val saved = insertExpenseScoped(copy, operationId, owner) { queued = true }
        if (!queued) preferenceManager.completeExpenseSubmission(operationId)
        saved.getOrThrow()
    }

    override suspend fun deviceClockRunsFast(): Boolean = authRepository.deviceClockRunsFast()

    // Backup restore and Replace live in BackupRestoreRepository; these keep the public API.
    suspend fun restoreBackup(
        backup: BackupFormat.ParsedBackup,
        expectedUid: String,
        beforeMergeExpenseRead: ((List<String>) -> Unit)? = null,
        afterMergePostExpenseStep: ((String) -> Unit)? = null,
        useFileSettings: Boolean = false,
    ): Result<RestoreUtils.RestoreResult> =
        backupRestore.restoreBackup(backup, expectedUid, beforeMergeExpenseRead, afterMergePostExpenseStep, useFileSettings)

    suspend fun readMergeSettings(backup: BackupFormat.ParsedBackup, expectedUid: String): Result<MergeSettings> =
        backupRestore.readMergeSettings(backup, expectedUid)

    suspend fun planReplace(backup: BackupFormat.ParsedBackup): Result<ReplacePlanner.ReplacePlan> =
        backupRestore.planReplace(backup)

    suspend fun getRestoreOperation(expectedUid: String? = null): ReplacePlanner.RestoreOperationDoc? =
        backupRestore.getRestoreOperation(expectedUid)

    suspend fun executeReplace(
        backup: BackupFormat.ParsedBackup,
        expectedUid: String,
        faultHooks: ReplacePlanner.ReplaceFaultHooks? = null,
        isResume: Boolean = false,
    ): Result<ReplacePlanner.ReplaceResult> = backupRestore.executeReplace(backup, expectedUid, faultHooks, isResume)

    suspend fun resumeReplace(
        operation: ReplacePlanner.RestoreOperationDoc,
        backup: BackupFormat.ParsedBackup,
        expectedUid: String,
        faultHooks: ReplacePlanner.ReplaceFaultHooks? = null,
    ): Result<ReplacePlanner.ReplaceResult> = backupRestore.resumeReplace(operation, backup, expectedUid, faultHooks)

    suspend fun rollbackReplace(
        operation: ReplacePlanner.RestoreOperationDoc,
        expectedUid: String,
        faultHooks: ReplacePlanner.ReplaceFaultHooks? = null,
    ): Result<Unit> = backupRestore.rollbackReplace(operation, expectedUid, faultHooks)

    suspend fun dismissCompletedOperation(expectedUid: String): Result<Unit> =
        backupRestore.dismissCompletedOperation(expectedUid)

    /**
     * Wipe every known account document while retaining meta/accountDeletion. Queries
     * explicitly use SERVER so an offline or incomplete cache can never be mistaken for
     * an empty account before Firebase Auth is irreversibly deleted.
     */
    // DEL-1: iterates the shared FirestorePaths registry rather than an independent,
    // hand-maintained list — a new deletable collection/doc added there is picked up
    // here automatically, and FirestorePathsTest fails if a new path is ever added to
    // the registry without being classified as deletable or intentionally retained.
    override suspend fun deleteAllUserData(): Result<Unit> = runSuspendCatching {
        val u = uid() ?: throw IllegalStateException("Not signed in")
        allTimeHistoryStore.clear(u)
        for (name in FirestorePaths.DELETABLE_USER_COLLECTIONS) {
            deleteCollectionBatched(userCol(u, name))
        }
        val docRefs = FirestorePaths.DELETABLE_USER_DOCS.map { userCol(u, it.collection).document(it.id) }
        for (ref in docRefs) {
            ref.delete().await()
        }

        for (name in FirestorePaths.DELETABLE_USER_COLLECTIONS) {
            check(userCol(u, name).limit(1).get(Source.SERVER).await().isEmpty) {
                "$name deletion verification failed"
            }
        }
        for (ref in docRefs) {
            check(!ref.get(Source.SERVER).await().exists()) {
                "${ref.path} deletion verification failed"
            }
        }
    }

    private suspend fun deleteCollectionBatched(
        col: com.google.firebase.firestore.CollectionReference,
    ) {
        while (true) {
            val snap = col.limit(400).get(Source.SERVER).await()
            if (snap.isEmpty) return
            val batch = firestore.batch()
            snap.documents.forEach { batch.delete(it.reference) }
            batch.commit().await()
        }
    }

    override suspend fun sumMonthExpenses(startMillis: Long, endMillis: Long, excludeExpenseId: String): Double {
        val u = uid() ?: throw IllegalStateException("Not signed in")
        val scoped = expCol(u)
            .whereGreaterThanOrEqualTo("dateMillis", startMillis)
            .whereLessThan("dateMillis", endMillis)
            .whereEqualTo("transactionType", "expense")

        // sum() has no way to skip the legacy soft-deleted rows in a single pass:
        // `deleted` is absent on every row written since, so no equality filter
        // matches both shapes, and an inequality would collide with the range on
        // dateMillis. Summing the deleted subset on its own and subtracting it is
        // one extra aggregate read (still ~1 per 1,000 documents) and — unlike
        // purging the rows — leaves the user's data untouched.
        // Both passes need `amount` in their composite index, because an aggregation
        // indexes the field it aggregates, not just the ones it filters on:
        // (transactionType, dateMillis, amount) and (transactionType, deleted,
        // dateMillis, amount). Getting this wrong fails with FAILED_PRECONDITION at
        // runtime and nowhere else — the emulator invents indexes on demand, and the
        // caller swallows the error, so only a real device with a budget set shows it.
        val sumField = AggregateField.sum("amount")
        // A cache-only query may omit arbitrarily many rows. Let the caller disclose
        // the failed budget check once the expense itself has been saved or queued.
        val liveSnap = scoped.aggregate(sumField).get(AggregateSource.SERVER).await()
        val deletedSnap = scoped.whereEqualTo("deleted", true)
            .aggregate(sumField).get(AggregateSource.SERVER).await()
        val liveSum = (liveSnap.get(sumField) as? Number)?.toDouble() ?: 0.0
        val deletedSum = (deletedSnap.get(sumField) as? Number)?.toDouble() ?: 0.0
        var totalMinor = CurrencyUtils.toMinorUnits(liveSum) - CurrencyUtils.toMinorUnits(deletedSum)

        if (excludeExpenseId.isNotEmpty()) {
            val excluded = expDoc(u, excludeExpenseId).get(Source.SERVER).await()
            check(!excluded.metadata.hasPendingWrites()) { "BUDGET_PENDING_WRITES" }
            val excludedDate = excluded.getLong("dateMillis")
            if (excluded.getString("transactionType") == "expense" &&
                excluded.getBoolean("deleted") != true &&
                excludedDate != null &&
                excludedDate in startMillis until endMillis
            ) {
                val excludedAmt = (excluded.get("amount") as? Number)?.toDouble()
                    ?: (excluded.get("amount") as? String)?.toDoubleOrNull()
                    ?: 0.0
                totalMinor -= CurrencyUtils.toMinorUnits(excludedAmt)
            }
        }

        check(uid() == u) { "AUTH_ACCOUNT_CHANGED" }
        return CurrencyUtils.fromMinorUnits(kotlin.math.max(0L, totalMinor))
    }

    private val _recordIncomplete = MutableStateFlow(true)
    override val recordIncomplete: StateFlow<Boolean> = _recordIncomplete.asStateFlow()
    override val currentRecordAccountId: String? get() = authRepository.currentUserId
    override val recordAccountId: Flow<String?> = authRepository.authState.map { it?.uid }.distinctUntilChanged()

    /** Dedicated uncapped Records corpus; analytics/export keep their existing cap. */
    override val recordExpenses: Flow<List<Expense>> = observeRecordExpenses(null, null)
    override fun getRecordExpensesInRange(start: Long, end: Long): Flow<List<Expense>> = observeRecordExpenses(start, end)
    private val incompleteRecordQueries = mutableSetOf<String>()
    private val failedRecordQueries = mutableSetOf<String>()
    @Synchronized private fun markRecordFailed(key: String, failed: Boolean) {
        if (failed) failedRecordQueries.add(key) else failedRecordQueries.remove(key)
        if (failedRecordQueries.isEmpty()) markListenerHealthy(ListenerSource.RECORD_EXPENSES)
        else markListenerFailed(ListenerSource.RECORD_EXPENSES)
    }
    @Synchronized private fun markRecordIncomplete(key: String, incomplete: Boolean) {
        if (incomplete) incompleteRecordQueries.add(key) else incompleteRecordQueries.remove(key)
        _recordIncomplete.value = incompleteRecordQueries.isNotEmpty()
    }
    private fun observeRecordExpenses(start: Long?, end: Long?): Flow<List<Expense>> = perUserFlow(emptyList()) { u ->
        if (start == null || end == null) {
            callbackFlow {
                val key = java.util.UUID.randomUUID().toString()
                markRecordIncomplete(key, true)
                trySend(emptyList())
                val job = launch {
                    allTimeHistoryStore.observe(u).collect { state ->
                        if (authRepository.currentUserId != u) return@collect
                        markRecordIncomplete(key, state.incomplete)
                        markRecordFailed(key, state.error)
                        trySend(state.items)
                    }
                }
                awaitClose {
                    job.cancel()
                    markRecordIncomplete(key, false)
                    markRecordFailed(key, false)
                }
            }
        } else {
            callbackFlow {
                val key = java.util.UUID.randomUUID().toString()
                val active = java.util.concurrent.atomic.AtomicBoolean(true)
                markRecordIncomplete(key, true)
                trySend(emptyList())
                val base = expCol(u)
                    .whereGreaterThanOrEqualTo("dateMillis", start).whereLessThan("dateMillis", end)
                val sub = base.orderBy("dateMillis", Query.Direction.DESCENDING)
                    .addSnapshotListener(com.google.firebase.firestore.MetadataChanges.INCLUDE) { snap, error ->
                        if (!active.get() || authRepository.currentUserId != u) return@addSnapshotListener
                        if (error != null) {
                            markRecordIncomplete(key, true)
                            markRecordFailed(key, true)
                        }
                        if (snap != null) {
                            markRecordIncomplete(key, snap.metadata.isFromCache || snap.metadata.hasPendingWrites())
                            markRecordFailed(key, false)
                            trySend(snap.documents.mapNotNull { expenseFromDoc(it)?.takeIf { e -> !e.deleted } })
                        }
                    }
                awaitClose {
                    active.set(false)
                    sub.remove()
                    markRecordIncomplete(key, false)
                    markRecordFailed(key, false)
                }
            }
        }
    }

    override val allExpenses: Flow<List<Expense>> get() = analyticsExpenses.map { it.expenses }

    override val analyticsExpenses: Flow<AnalyticsExpenseSnapshot> = perUserFlow(AnalyticsExpenseSnapshot()) { u ->
        callbackFlow {
            var latest = AnalyticsExpenseSnapshot()
            val active = java.util.concurrent.atomic.AtomicBoolean(true)
            val sub = expCol(u)
                .orderBy("dateMillis", Query.Direction.DESCENDING)
                .limit(ALL_EXPENSES_CAP + 1)
                .addSnapshotListener(com.google.firebase.firestore.MetadataChanges.INCLUDE) { snap, error ->
                    if (!active.get() || authRepository.currentUserId != u) return@addSnapshotListener
                    if (error != null) {
                        Log.w(TAG, "expenses listener error", error)
                        markListenerFailed(ListenerSource.ALL_EXPENSES)
                        latest = latest.copy(provisional = true)
                        trySend(latest)
                    }
                    if (snap != null) {
                        markListenerHealthy(ListenerSource.ALL_EXPENSES)
                        val docs = snap.documents
                        val truncated = docs.size > ALL_EXPENSES_CAP.toInt()
                        markTruncation(ListenerSource.ALL_EXPENSES, truncated)
                        // Soft-deleted rows consume cap slots because older live rows may lack
                        // the deleted field. Filter them before emitting the limited results.
                        latest = AnalyticsExpenseSnapshot(
                            expenses = docs.take(ALL_EXPENSES_CAP.toInt()).mapNotNull { doc ->
                                expenseFromDoc(doc)?.takeIf { !it.deleted }
                            },
                            truncated = truncated,
                            provisional = snap.metadata.isFromCache || snap.metadata.hasPendingWrites(),
                        )
                        trySend(latest)
                    }
                }
            awaitClose {
                active.set(false)
                sub.remove()
                markListenerHealthy(ListenerSource.ALL_EXPENSES)
                markTruncation(ListenerSource.ALL_EXPENSES, false)
            }
        }
    }

    override suspend fun countExpensesForCategory(categoryId: String): Int {
        val u = uid() ?: return 0
        // Live rows only: the delete dialog says "N transactions will move to
        // Uncategorized", and soft-deleted rows are invisible everywhere else,
        // so counting them inflates the warning. (Reassignment itself still
        // repoints them — harmless, and it needs no count.)
        return expenseDocsForCategory(u, categoryId).count { it.getBoolean("deleted") != true }
    }

    override suspend fun updateExpenseTypesForCategory(categoryId: String, transactionType: String): Result<Unit> =
        runSuspendCatching {
            requireVerifiedEmail()
            val u = uid() ?: throw IllegalStateException("Not signed in")
            val docs = expenseDocsForCategory(u, categoryId)
            var unfixable = 0
            // Coerce legacy numeric categoryId to canonical string id (AUS-A11) and omit
            // updatedAt (web parity) so rows with slightly skewed future timestamps are
            // preserved under monotonicallyIncreasingUpdatedAt().
            val updateMap = mapOf(
                "categoryId" to categoryId,
                "transactionType" to transactionType,
                "idempotencyKey" to FieldValue.delete(),
                "writeFence" to expenseWriteFence(expenseRecoveryGeneration(readExpenseRestore(u))),
            )
            docs.chunked(450).forEach { chunk ->
                try {
                    firestore.runBatch { batch ->
                        chunk.forEach { doc ->
                            batch.update(doc.reference, updateMap)
                        }
                    }.await()
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (e: Exception) {
                    // Only split a permanently rules-rejected batch. Retrying a
                    // transient/quota/auth failure one row at a time can partially
                    // migrate a chunk and amplify both writes and failure impact.
                    if (!e.isPermissionDenied()) throw e
                    // Same failure shape reassignExpenses() guards against: a
                    // rules-rejected row fails its whole chunk, and the inert
                    // legacy rows documented in docs/maintenance.md can never
                    // pass validation on merge. Retry one document at a time so
                    // the healthy rows still land.
                    Log.w(TAG, "batch type change rejected — retrying one at a time")
                    chunk.forEach { doc ->
                        try {
                            doc.reference.update(updateMap).await()
                        } catch (cancelled: CancellationException) {
                            throw cancelled
                        } catch (docError: Exception) {
                            if (!docError.isPermissionDenied()) throw docError
                            unfixable++
                            if (com.aus.ausgegeben.BuildConfig.DEBUG) {
                                Log.w(TAG, "could not update type on ${doc.id}", docError)
                            }
                        }
                    }
                }
            }
            if (unfixable > 0) {
                throw IllegalStateException(
                    "$unfixable expense(s) could not be moved to the new type",
                )
            }
        }

    // ── Helpers ──

    /** Resolve strings against the user's saved app language (not system / stale context). */
    private suspend fun localizedContext(): Context {
        val lang = preferenceManager.languageFlow.first()
        val config = Configuration(appContext.resources.configuration)
        config.setLocales(LocaleList.forLanguageTags(lang))
        return appContext.createConfigurationContext(config)
    }

    private fun roundAmount(amount: Double): Double = CurrencyUtils.roundAmount(amount)

    /**
     * Firestore equality is type-sensitive. Older Android builds stored categoryId as a number;
     * UUID migration stores strings. Match both so delete/dedupe never miss legacy rows.
     */
    private suspend fun expenseDocsForCategory(
        u: String,
        categoryId: String,
        source: Source = Source.SERVER,
    ): List<DocumentSnapshot> = coroutineScope {
        val byStringDeferred = async { expCol(u).whereEqualTo("categoryId", categoryId).get(source).await().documents }
        val byNumberDeferred = async {
            categoryId.toLongOrNull()?.let { n ->
                expCol(u).whereEqualTo("categoryId", n).get(source).await().documents
            }.orEmpty()
        }
        (byStringDeferred.await() + byNumberDeferred.await()).distinctBy { it.id }
    }

    /**
     * Point a set of expenses at [toCategoryId], tolerating documents the rules refuse.
     * Returns how many could not be reassigned.
     *
     * A Firestore batch commits all or nothing, so one row the rules reject took its
     * whole chunk of up to 450 down with it. That is not hypothetical: rows written
     * by builds predating the field allowlist carry extra keys, and on a real account
     * they were 39 of 89 expenses — enough that a single chunk almost always
     * contained one, so the sweep repaired nothing and retried on every launch.
     *
     * The batch stays the fast path; a rejected commit is retried one document at a
     * time so the healthy rows still land. Unfixable rows are counted, not thrown:
     * a document the rules will never accept must not keep blocking the ones they will.
     * Mirrors reassignExpenses() in the web repository.
     */
    private suspend fun reassignExpenses(
        uid: String,
        docs: List<DocumentSnapshot>,
        toCategoryId: String,
    ): Int {
        if (docs.isEmpty()) return 0
        var unfixable = 0
        // Omit updatedAt (web parity) so rows with slightly skewed future timestamps
        // preserve their stored updatedAt under monotonicallyIncreasingUpdatedAt().
        val updateMap = mapOf(
            "categoryId" to toCategoryId,
            "idempotencyKey" to FieldValue.delete(),
            "writeFence" to expenseWriteFence(expenseRecoveryGeneration(readExpenseRestore(uid))),
        )
        docs.chunked(450).forEach { chunk ->
            try {
                firestore.runBatch { batch ->
                    chunk.forEach { doc ->
                        batch.update(doc.reference, updateMap)
                    }
                }.await()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                // Retry only a known permanent rules rejection. Transient, auth, quota,
                // and unknown failures must abort so category deletion keeps its source.
                if (!error.isPermissionDenied()) throw error
                chunk.forEach { doc ->
                    try {
                        doc.reference.update(updateMap).await()
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (itemError: Exception) {
                        if (!itemError.isPermissionDenied()) throw itemError
                        unfixable += 1
                    }
                }
            }
        }
        return unfixable
    }

    private fun Exception.isPermissionDenied(): Boolean =
        this is com.google.firebase.firestore.FirebaseFirestoreException &&
            code == com.google.firebase.firestore.FirebaseFirestoreException.Code.PERMISSION_DENIED

    /** Returns how many rows the rules refused, so callers can at least report it. */
    private suspend fun reassignCategoryExpenses(
        u: String,
        fromCategoryId: String,
        toCategoryId: String,
    ): Int = reassignExpenses(u, expenseDocsForCategory(u, fromCategoryId), toCategoryId)

    private suspend fun deleteCategoryInto(
        u: String,
        fromCategoryId: String,
        toCategoryId: String?,
        keepBudget: Boolean = false,
    ) {
        val source = catDoc(u, fromCategoryId)
        val sourceSnap = source.get(com.google.firebase.firestore.Source.SERVER).await()
        check((sourceSnap.getLong("recurringTemplateCount") ?: 0) == 0L) { "CATEGORY_HAS_RECURRING" }
        val barrierTs = maxOf(System.currentTimeMillis(), sourceSnap.getLong("updatedAt") ?: 0L)
        source.set(
            mapOf("deletionState" to "deleting", "updatedAt" to barrierTs),
            SetOptions.merge(),
        ).await()
        try {
            var linked = expenseDocsForCategory(u, fromCategoryId)
            if (toCategoryId == null) {
                if (linked.any { it.getBoolean("deleted") != true }) throw CategoryInUseException()
            } else {
                if (linked.isNotEmpty()) {
                    if (toCategoryId == UNCATEGORIZED_ID) ensureUncategorizedCategory(u)
                    reassignExpenses(u, linked, toCategoryId)
                }
                linked = expenseDocsForCategory(u, fromCategoryId)
                if (linked.isNotEmpty()) throw CategoryInUseException()
            }
            val budgetRef = budgetCol(u).document(fromCategoryId)
            if (toCategoryId != null && keepBudget) {
                val keptRef = budgetCol(u).document(toCategoryId)
                firestore.runTransaction { transaction ->
                    val budget = transaction.get(budgetRef).data
                    val kept = transaction.get(keptRef)
                    if (budget != null && !kept.exists()) {
                        transaction.set(keptRef, budget + ("updatedAt" to System.currentTimeMillis()))
                    }
                    transaction.delete(budgetRef)
                    transaction.delete(source)
                    Unit
                }.await()
            } else {
                firestore.runBatch { batch -> batch.delete(budgetRef); batch.delete(source) }.await()
            }
        } catch (cancelled: CancellationException) {
            reopenCategoryAfterFailedDelete(source, barrierTs)
            throw cancelled
        } catch (error: Exception) {
            reopenCategoryAfterFailedDelete(source, barrierTs)
            throw error
        }
    }

    private suspend fun reopenCategoryAfterFailedDelete(
        source: com.google.firebase.firestore.DocumentReference,
        minUpdatedAt: Long = 0L,
    ) {
        // Run inside NonCancellable so coroutine cancellation (e.g. navigation or sign-out
        // mid-delete) does not leave the category permanently stuck in deletionState="deleting".
        kotlinx.coroutines.withContext(kotlinx.coroutines.NonCancellable) {
            try {
                source.update(
                    mapOf(
                        "deletionState" to FieldValue.delete(),
                        "updatedAt" to maxOf(System.currentTimeMillis(), minUpdatedAt),
                    ),
                ).await()
            } catch (cleanupError: Exception) {
                Log.w(TAG, "category deletion barrier remains; retry will resume", cleanupError)
            }
        }
    }

    /**
     * Remove the amount, note and date of transactions the user has deleted (PRIV-001). The row
     * stays, so other devices still learn of the deletion, and keeps values validExpense accepts,
     * so older clients can still read, back up and roll it back.
     *
     * `deleteFence` is written by every in-app deletion and removed here, so it marks what is
     * left to do: with nothing pending this costs one read. Rows the legacy backend flagged as
     * deleted have no fence and are never touched (see docs/maintenance.md). Same as web.
     */
    private suspend fun clearDeletedExpenses(u: String) {
        val deleted = expCol(u).whereGreaterThanOrEqualTo("deleteFence.generation", "")
            .limit(CLEAR_DELETED_PAGE_SIZE).get(Source.SERVER).await()
            .documents.filter { it.getBoolean("deleted") == true }
        if (deleted.isEmpty()) return
        firestore.runBatch { batch -> deleted.forEach { batch.update(it.reference, clearedExpenseContent) } }.await()
    }

    /**
     * Reassign one restartable page of expenses whose categoryId no longer exists.
     */
    private data class OrphanRepairPageResult(
        val unfixable: Int,
        val complete: Boolean,
        val nextCursor: String?,
    )

    private suspend fun repairOrphanPage(u: String, cursor: String?): OrphanRepairPageResult {
        val catIds = catCol(u).get().await().documents.map { it.id }.toSet()
        if (catIds.isEmpty()) return OrphanRepairPageResult(0, true, null)
        var query = expCol(u).orderBy(FieldPath.documentId()).limit(ORPHAN_PAGE_SIZE)
        if (cursor != null) query = query.startAfter(cursor)
        val snap = query.get().await()
        val orphans = snap.documents.filter { doc ->
            // Soft-deleted rows are filtered out of every read path and excluded from
            // the month total, so repointing them would only spend writes on rows
            // nothing reads. They are left exactly as they are — legacy data is
            // tolerated here, never rewritten and never destroyed (see docs/maintenance.md).
            if (doc.getBoolean("deleted") == true) return@filter false
            val cid = doc.get("categoryId")?.toString().orEmpty()
            cid.isNotEmpty() && cid !in catIds
        }
        val unfixable = if (orphans.isNotEmpty()) {
            ensureUncategorizedCategory(u)
            reassignExpenses(u, orphans, UNCATEGORIZED_ID)
        } else 0
        Log.i(TAG, "Repaired ${orphans.size - unfixable} orphaned expense(s), $unfixable unfixable")
        return OrphanRepairPageResult(
            unfixable = unfixable,
            complete = snap.size() < ORPHAN_PAGE_SIZE.toInt(),
            nextCursor = snap.documents.lastOrNull()?.id,
        )
    }

    private suspend fun ensureUncategorizedCategory(u: String) {
        val ref = catDoc(u, UNCATEGORIZED_ID)
        val existing = ref.get().await()
        if (existing.exists()) {
            if (existing.getString("deletionState") == "deleting") {
                val storedAt = existing.getLong("updatedAt") ?: 0L
                ref.update(
                    mapOf(
                        "deletionState" to FieldValue.delete(),
                        "updatedAt" to maxOf(System.currentTimeMillis(), storedAt),
                    ),
                ).await()
            }
            return
        }
        val uncategorized = Category(
            id = UNCATEGORIZED_ID,
            name = localizedContext().getString(R.string.record_unknown_category),
            iconName = "help_outline",
            colorInt = 0xff8e8e96.toInt(),
            transactionType = "expense",
            sortOrder = 999,
        )
        ref.set(categoryPayload(uncategorized)).await()
    }

    /**
     * Legacy-backend fields the Expense entity does not model. The safety snapshot
     * carries them (as web's does) so a rollback can recreate a row the failed replace
     * deleted without losing them. Nulls are dropped: absent and null mean the same.
     */
    private fun legacyExpenseFields(m: Map<String, Any?>): Map<String, Any> = buildMap {
        (m["cloudId"] as? String)?.let { put("cloudId", it) }
        m["categoryCloudId"]?.takeIf { it is String || it is Number }?.let { put("categoryCloudId", it) }
        (m["receiptImagePath"] as? String)?.let { put("receiptImagePath", it) }
    }

    private fun categoryFromDoc(doc: DocumentSnapshot): Category? {
        val name = doc.getString("name")?.trim().orEmpty()
        if (name.isEmpty()) return null
        return Category(
            id = doc.id,
            name = name,
            iconName = doc.getString("iconName") ?: "shopping_bag",
            colorInt = (doc.getLong("colorInt") ?: 0xff6a9fd4).toInt(),
            transactionType = doc.getString("transactionType") ?: "expense",
            sortOrder = (doc.getLong("sortOrder") ?: 0).toInt(),
            migrationState = doc.getString("migrationState"),
            pendingTransactionType = doc.getString("pendingTransactionType"),
        )
    }

    private fun expenseFromDoc(doc: com.google.firebase.firestore.DocumentSnapshot): Expense? {
        return runCatching {
            val categoryId = when (val raw = doc.get("categoryId")) {
                is String -> raw
                is Number -> raw.toLong().toString()
                else -> UNCATEGORIZED_ID
            }
            val amount = when (val raw = doc.get("amount")) {
                is Number -> raw.toDouble()
                is String -> raw.toDoubleOrNull() ?: 0.0
                else -> 0.0
            }.takeIf { it.isFinite() } ?: 0.0
            val dateMillis = when (val raw = doc.get("dateMillis")) {
                is Number -> raw.toLong()
                else -> 0L
            }
            Expense(
                id = doc.id,
                amount = amount,
                dateMillis = dateMillis,
                categoryId = categoryId,
                note = doc.getString("note") ?: "",
                transactionType = doc.getString("transactionType") ?: "expense",
                deleted = doc.getBoolean("deleted") ?: false,
                hasPendingWrites = doc.metadata.hasPendingWrites(),
            )
        }.getOrNull()
    }

    /**
     * The rules refuse a category revision below the stored one, and a device whose clock
     * runs ahead may have written that. An edit passes it on as its lower bound (SYNC-003).
     */
    private fun storedRevision(doc: DocumentSnapshot): Long = when (val stored = doc.get("updatedAt")) {
        is Number -> stored.toLong()
        is com.google.firebase.Timestamp -> stored.toDate().time
        else -> 0L
    }

    private fun categoryPayload(c: Category, storedRevision: Long = 0L): Map<String, Any> = buildMap {
        put("name", c.name)
        put("iconName", c.iconName)
        put("colorInt", c.colorInt.toLong())
        put("transactionType", c.transactionType)
        put("sortOrder", c.sortOrder)
        put("updatedAt", maxOf(System.currentTimeMillis(), storedRevision))
        c.migrationState?.let { put("migrationState", it) }
        c.pendingTransactionType?.let { put("pendingTransactionType", it) }
    }

    // idempotencyKey is only ever written on insert. firestore.rules allows the field
    // but does not require it, so updates keep merging without having to carry it.
    /** The editable fields as an edit stores them (rounded amount, trimmed note); see expenseUpdatePatch. */
    private fun canonicalExpenseFields(e: Expense): Map<String, Any?> = mapOf(
        "amount" to roundAmount(e.amount),
        "dateMillis" to e.dateMillis,
        "categoryId" to e.categoryId,
        "note" to e.note.trim().take(2000),
        "transactionType" to e.transactionType,
    )

    private fun expensePayload(e: Expense, idempotencyKey: String? = null) = buildMap {
        put("amount", e.amount)
        put("dateMillis", e.dateMillis)
        put("categoryId", e.categoryId)
        put("note", e.note)
        put("transactionType", e.transactionType)
        put("updatedAt", System.currentTimeMillis())
        if (idempotencyKey != null) put("idempotencyKey", idempotencyKey)
    }
}
