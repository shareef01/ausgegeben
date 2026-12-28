package com.aus.ausgegeben.data

import com.aus.ausgegeben.data.entity.Category
import com.aus.ausgegeben.data.entity.Expense
import com.aus.ausgegeben.data.entity.RecurringTemplate
import com.aus.ausgegeben.util.BackupFormat
import com.aus.ausgegeben.util.CurrencyUtils
import com.aus.ausgegeben.util.OccurrenceReceipt
import com.aus.ausgegeben.util.RecurringBackupSection
import com.aus.ausgegeben.util.ReplacePlanner
import com.aus.ausgegeben.util.RestoreBatches
import com.aus.ausgegeben.util.RestoreUtils
import com.aus.ausgegeben.util.SafetySnapshot
import com.aus.ausgegeben.util.runSuspendCatching
import com.google.firebase.firestore.CollectionReference
import com.google.firebase.firestore.DocumentReference
import com.google.firebase.firestore.DocumentSnapshot
import com.google.firebase.firestore.FieldPath
import com.google.firebase.firestore.FieldValue
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.FirebaseFirestoreException
import com.google.firebase.firestore.SetOptions
import com.google.firebase.firestore.Source
import com.google.firebase.firestore.Transaction
import com.google.firebase.firestore.WriteBatch
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlin.math.roundToLong
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.tasks.await

/**
 * Maximum records per safety-snapshot document, matching web's restoreLimits.ts.
 * SnapshotChunks also limits each document by its estimated UTF-8 size.
 */
internal const val SNAPSHOT_CHUNK_SIZE = 300

private const val CAPTURE_LEASE_DURATION_MS = 240_000L

/**
 * Most expense or receipt chunks one snapshot may have. firestore.rules accepts only
 * chunk_0..99 and receipt_chunk_0..99, which caps how much one account can park in
 * restoreSnapshot; keep the two in step.
 */
internal const val MAX_SNAPSHOT_CHUNKS = 100

/**
 * Firestore accepts at most 30 values in an `in`/`whereIn` filter, so the AUD-006 revision
 * read-back is paged at that size. Mirrors web RESTORE_REVISION_QUERY_LIMIT.
 */
internal const val REVISION_QUERY_LIMIT = 30

/**
 * What [BackupRestoreRepository] borrows from [AppRepository]: Firestore paths, the
 * signed-in user, the document mappers and the budget/recurring writers. Implemented by
 * a private object inside AppRepository, so those helpers stay private there and the
 * moved code keeps calling them unqualified, through interface delegation.
 */
internal interface BackupRestoreHost {
    val firestore: FirebaseFirestore
    fun uid(): String?
    fun requireVerifiedEmail()
    fun catCol(uid: String): CollectionReference
    fun catDoc(uid: String, id: String): DocumentReference
    fun expCol(uid: String): CollectionReference
    fun expDoc(uid: String, id: String): DocumentReference
    fun budgetCol(u: String): CollectionReference
    fun settingsPrefsDoc(uid: String): DocumentReference
    fun restoreOpDoc(uid: String): DocumentReference
    fun snapshotCol(uid: String): CollectionReference
    fun snapshotDoc(uid: String, id: String): DocumentReference
    fun categoryFromDoc(doc: DocumentSnapshot): Category?
    fun expenseFromDoc(doc: DocumentSnapshot): Expense?
    fun legacyExpenseFields(m: Map<String, Any?>): Map<String, Any>
    fun roundAmount(amount: Double): Double
    suspend fun applyBudgetCollection(
        u: String,
        budgets: List<com.aus.ausgegeben.data.entity.CategoryBudget>,
        replace: Boolean,
        fenceUpdate: (() -> Map<String, Any>)? = null,
    )
    suspend fun applyRecurringCollection(
        u: String,
        section: RecurringBackupSection,
        replace: Boolean,
        fenceUpdate: (() -> Map<String, Any>)? = null,
        deleteExtraReceipts: Boolean = false,
    )
    suspend fun restoreCategoryBudget(
        u: String,
        budget: com.aus.ausgegeben.data.entity.CategoryBudget,
        extraWrite: ((com.google.firebase.firestore.Transaction) -> Unit)? = null,
    )
    suspend fun restoreRecurringTemplate(
        u: String,
        template: RecurringTemplate,
        extraWrite: ((com.google.firebase.firestore.Transaction) -> Unit)? = null,
    )
    suspend fun restoreRecurringReceiptBatch(
        u: String,
        receipts: List<com.aus.ausgegeben.util.OccurrenceReceipt>,
        extraWrite: ((WriteBatch) -> Unit)? = null,
    )
}

/** What a merge finds before it starts: whether the account has transactions, and its own settings. */
data class MergeSettings(val inUse: Boolean, val currency: String, val monthlyBudget: Double?)

/**
 * Ends the operation id of a merge that started in an account without transactions (web
 * parity). A retry finds the rows of the first attempt and could no longer tell.
 */
private const val NEW_ACCOUNT_MARK = ":new"

/**
 * Backup restore (merge) and the journalled Replace: planning, the recovery lease, the
 * Firestore safety snapshot, execution, resume and rollback. Moved out of AppRepository
 * unchanged; AppRepository forwards its public backup functions here, so callers and
 * tests are unaffected.
 */
internal class BackupRestoreRepository(
    private val host: BackupRestoreHost,
    private val preferenceManager: PreferenceManager,
) : BackupRestoreHost by host {
    private val activeReplaceOperations = ConcurrentHashMap.newKeySet<String>()

    /** Web hasTransactions parity. Deleted rows stay on the server and don't count. Live rows
     *  carry no `deleted` field, so no single filter finds them. */
    private suspend fun hasTransactions(u: String): Boolean {
        val source = com.google.firebase.firestore.AggregateSource.SERVER
        val all = expCol(u).count().get(source).await().count
        return all > 0 && all > expCol(u).whereEqualTo("deleted", true).count().get(source).await().count
    }

    /** The account's own currency and budget: the stored ones, or a newer change on this device. */
    private fun accountMoneySettings(stored: DocumentSnapshot, local: SyncedPreferences): Pair<String, Double?> =
        if (stored.exists() && (stored.getLong("updatedAt") ?: 0L) >= local.updatedAt) {
            (stored.getString("currency") ?: "EUR") to stored.getDouble("monthlyBudget")?.takeIf { it > 0.0 }
        } else {
            local.currency to local.monthlyBudget
        }

    private fun resumesMerge(progress: DocumentSnapshot, fingerprint: String, generation: String) =
        progress.getString("fingerprint") == fingerprint && progress.getString("generation") == generation &&
            progress.getString("platform") == "android"

    /** What [restoreBackup] will do with the currency and budget, for the confirmation. */
    suspend fun readMergeSettings(backup: BackupFormat.ParsedBackup, expectedUid: String): Result<MergeSettings> = runSuspendCatching {
        check(uid() == expectedUid) { "AUTH_ACCOUNT_CHANGED" }
        val stored = settingsPrefsDoc(expectedUid).get(Source.SERVER).await()
        val progress = restoreOpDoc(expectedUid).parent.document(FirestorePaths.MERGE_PROGRESS_DOC).get(Source.SERVER).await()
        val generation = expenseRecoveryGeneration(restoreOpDoc(expectedUid).get(Source.SERVER).await())
        val inUse = if (resumesMerge(progress, ReplacePlanner.computeBackupFingerprint(backup), generation)) {
            progress.getString("operationId")?.endsWith(NEW_ACCOUNT_MARK) != true
        } else {
            hasTransactions(expectedUid)
        }
        val (currency, monthlyBudget) = accountMoneySettings(stored, preferenceManager.snapshotSyncedPreferences())
        MergeSettings(inUse, currency, monthlyBudget)
    }

    /**
     * Merges [backup] into the account. An account that has transactions keeps its currency
     * and monthly budget unless [useFileSettings]; amounts are never converted (FIN-002).
     */
    suspend fun restoreBackup(
        backup: BackupFormat.ParsedBackup,
        expectedUid: String,
        beforeMergeExpenseRead: ((List<String>) -> Unit)? = null,
        afterMergePostExpenseStep: ((String) -> Unit)? = null,
        useFileSettings: Boolean = false,
    ): Result<RestoreUtils.RestoreResult> = runSuspendCatching {
        val u = uid() ?: throw IllegalStateException("Not signed in")
        if (u != expectedUid) {
            throw IllegalStateException("AUTH_ACCOUNT_CHANGED")
        }
        requireVerifiedEmail()

        // AUD-005 pre-flight: the preferences write is the LAST step, and the rules require
        // its revision to exceed whatever is already stored while also staying inside their
        // five-minute future window. Work that out from the stored document now, so an
        // unwritable window refuses the restore before a single category or expense lands.
        val storedPreferencesRevision = settingsPrefsDoc(u).get(Source.SERVER).await()
            .getLong("updatedAt")
        val newTimestamp = BackupFormat.writablePreferencesRevision(
            backup.preferences.preferencesUpdatedAt,
            storedPreferencesRevision,
        ) ?: throw IllegalStateException("PREFERENCES_REVISION_UNWRITABLE")

        val progressRef = restoreOpDoc(u).parent.document(FirestorePaths.MERGE_PROGRESS_DOC)
        val fingerprint = ReplacePlanner.computeBackupFingerprint(backup)
        val used = hasTransactions(u)
        val (operationId, nextBatch, generation) = firestore.runTransaction { tx ->
            val recovery = tx.get(restoreOpDoc(u))
            val current = tx.get(progressRef)
            val generation = expenseRecoveryGeneration(recovery)
            if (resumesMerge(current, fingerprint, generation)) {
                Triple(checkNotNull(current.getString("operationId")), checkNotNull(current.getLong("nextBatch")).toInt(), generation)
            } else {
                val id = UUID.randomUUID().toString() + if (used) "" else NEW_ACCOUNT_MARK
                tx.set(progressRef, mapOf("operationId" to id, "nextBatch" to 0, "fingerprint" to fingerprint,
                    "generation" to generation, "platform" to "android"))
                Triple(id, 0, generation)
            }
        }.await()
        val categoryBatches = RestoreBatches.chunkByBudgetCheck(backup.categories.sortedBy { it.id }, 400) {
            it.transactionType != "expense"
        }
        val expenseBatches = RestoreBatches.chunkByCategory(backup.expenses.sortedBy { it.id }, 400) { it.categoryId }
        val budgetItems = if (backup.schemaVersion >= 2) backup.categoryBudgets.sortedBy { it.categoryId } else emptyList()
        val templateItems = if (backup.schemaVersion == 3 && backup.recurring != null) {
            backup.recurring.templates.sortedBy { it.id }
        } else emptyList()
        val receiptBatches = if (backup.schemaVersion == 3 && backup.recurring != null) {
            backup.recurring.receipts.sortedBy { it.id }.chunked(400)
        } else emptyList()
        val expenseOffset = categoryBatches.size
        val budgetOffset = expenseOffset + expenseBatches.size
        val templateOffset = budgetOffset + budgetItems.size
        val receiptOffset = templateOffset + templateItems.size
        val totalBatches = receiptOffset + receiptBatches.size
        check(nextBatch in 0..totalBatches) { "MERGE_CHECKPOINT_INVALID" }
        val pendingCategories = categoryBatches.drop(nextBatch).flatten()
        val existing = pendingCategories.map { it.id }.chunked(REVISION_QUERY_LIMIT).flatMap { ids ->
            catCol(u).whereIn(FieldPath.documentId(), ids).get(Source.SERVER).await().documents
        }.associateBy { it.id }
        for (category in pendingCategories) {
            val stored = existing[category.id] ?: continue
            val type = stored.getString("transactionType")
            check(type == null || type == category.transactionType) { "CATEGORY_TYPE_CONFLICT: ${category.id}" }
            check(stored.getString("deletionState") != "deleting" && stored.getString("migrationState") != "migrating") {
                "CATEGORY_BUSY: ${category.id}"
            }
        }
        for (index in nextBatch until categoryBatches.size) {
            val batch = firestore.batch()
            for (category in categoryBatches[index]) {
                val revision = existing[category.id]?.getLong("updatedAt")
                batch.set(catDoc(u, category.id), mapOf(
                    "name" to category.name.trim().take(80), "iconName" to category.iconName.take(63),
                    "colorInt" to category.colorInt.toLong(), "transactionType" to category.transactionType,
                    "sortOrder" to category.sortOrder, "id" to category.id,
                    "updatedAt" to BackupFormat.restoredCategoryRevision(category.updatedAt, existingRevision = revision),
                ), SetOptions.merge())
            }
            batch.update(progressRef, mapOf("operationId" to operationId, "nextBatch" to index + 1))
            batch.commit().await()
        }
        for (index in maxOf(0, nextBatch - categoryBatches.size) until expenseBatches.size) {
            val proposed = expenseBatches[index].map { row ->
                RestoredExpenseWrite(row.id, mapOf(
                    "amount" to ((row.amount * 100.0).roundToLong() / 100.0),
                    "dateMillis" to row.dateMillis,
                    "categoryId" to row.categoryId,
                    "note" to row.note.take(2000),
                    "transactionType" to row.transactionType,
                    "id" to row.id,
                    "deleted" to FieldValue.delete(),
                    "deleteFence" to FieldValue.delete(),
                ))
            }
            val ids = proposed.map { it.id }
            beforeMergeExpenseRead?.invoke(ids)
            val current = readStoredExpenseDocs(u, ids)
            val writeFence = expenseWriteFence(generation)
            val remaining = proposed.filterNot { matchesRestoredExpense(current[it.id]?.data, it.payload, overwrite = false) }
                .map { it.copy(payload = it.payload + ("writeFence" to writeFence)) }
            commitRestoredExpenses(u, remaining) { batch ->
                batch.update(progressRef, mapOf("operationId" to operationId, "nextBatch" to categoryBatches.size + index + 1))
            }
        }

        // 3. Preferences — `newTimestamp` was computed and validated in the pre-flight above.
        val validCurrencies = setOf("EUR", "USD", "GBP", "CHF")
        val validLocales = setOf("en", "de")
        val validThemes = setOf(
            "light", "dark", "system", "amoled", "midnight",
            "ocean", "forest", "sunset", "lavender", "soft_light"
        )
        val loc = if (backup.preferences.locale in validLocales) backup.preferences.locale else "en"
        val theme = if (backup.preferences.themeMode in validThemes) backup.preferences.themeMode else "system"
        for (index in maxOf(0, nextBatch - budgetOffset) until budgetItems.size) {
            val budget = budgetItems[index]
            restoreCategoryBudget(expectedUid, budget) { tx ->
                tx.update(progressRef, mapOf("operationId" to operationId, "nextBatch" to budgetOffset + index + 1))
            }
            afterMergePostExpenseStep?.invoke("budget:${budget.categoryId}")
        }
        for (index in maxOf(0, nextBatch - templateOffset) until templateItems.size) {
            val template = templateItems[index]
            restoreRecurringTemplate(expectedUid, template) { tx ->
                tx.update(progressRef, mapOf("operationId" to operationId, "nextBatch" to templateOffset + index + 1))
            }
            afterMergePostExpenseStep?.invoke("template:${template.id}")
        }
        for (index in maxOf(0, nextBatch - receiptOffset) until receiptBatches.size) {
            val chunk = receiptBatches[index]
            restoreRecurringReceiptBatch(expectedUid, chunk) { batch ->
                batch.update(progressRef, mapOf("operationId" to operationId, "nextBatch" to receiptOffset + index + 1))
            }
            afterMergePostExpenseStep?.invoke("receipts:$index")
        }

        // Backups carry no reminder or analytics-period settings, so keep this device's
        // (as web restore does). Hard-coded defaults here re-enabled a reminder the user
        // had switched off and reset it to 19:00 on every merge restore.
        val current = preferenceManager.snapshotSyncedPreferences()
        val takeFileSettings = useFileSettings || operationId.endsWith(NEW_ACCOUNT_MARK)
        fun syncedWith(currency: String?, monthlyBudget: Double?) = SyncedPreferences(
            currency = currency?.takeIf { it in validCurrencies } ?: "EUR",
            locale = loc,
            themeMode = theme,
            onboardingComplete = true,
            dailyReminder = current.dailyReminder,
            reminderHour = current.reminderHour,
            reminderMinute = current.reminderMinute,
            analyticsPeriod = current.analyticsPeriod,
            monthlyBudget = monthlyBudget?.takeIf { it > 0.0 && it < 1_000_000_000.0 }?.let(CurrencyUtils::roundAmount),
            updatedAt = newTimestamp,
        )

        val syncedPrefs = firestore.runTransaction { tx ->
            val stored = tx.get(settingsPrefsDoc(u))
            val currentProgress = tx.get(progressRef)
            check(currentProgress.getString("operationId") == operationId && currentProgress.getLong("nextBatch") == totalBatches.toLong()) {
                "MERGE_CHECKPOINT_CHANGED"
            }
            val next = if (takeFileSettings) {
                syncedWith(backup.preferences.currency, backup.preferences.monthlyBudget)
            } else {
                accountMoneySettings(stored, current).let { (currency, monthlyBudget) -> syncedWith(currency, monthlyBudget) }
            }
            tx.set(
                settingsPrefsDoc(u),
                buildMap<String, Any?> {
                    put("currency", next.currency)
                    put("locale", loc)
                    put("themeMode", theme)
                    put("onboardingComplete", true)
                    put("dailyReminder", next.dailyReminder)
                    put("reminderHour", next.reminderHour)
                    put("reminderMinute", next.reminderMinute)
                    put("analyticsPeriod", next.analyticsPeriod)
                    put("monthlyBudget", next.monthlyBudget)
                    put("updatedAt", newTimestamp)
                },
                SetOptions.merge(),
            )
            tx.delete(progressRef)
            next
        }.await()

        preferenceManager.applySyncedPreferences(syncedPrefs)

        RestoreUtils.RestoreResult(
            success = true,
            expensesRestored = backup.expenses.size,
            categoriesRestored = backup.categories.size,
            preferencesRestored = true,
        )
    }

    /**
     * Commits one batch of restored expenses, reconciling the one refusal the backup file
     * cannot predict: a stored revision ahead of this device's clock (AUD-006).
     *
     * The first attempt is what every restore path always wrote. A batch commits entirely or
     * not at all, so when the rules refuse it nothing was written: the stored revisions are
     * read back from the server and only the offending rows are retried, stepped just past
     * their stored value, so the retry cannot plant future timestamps on rows that never
     * needed them. [patchBatch] adds the journalled replace flow's restore-operation/lease
     * update to the same atomic batch on every attempt, so a retry never commits expenses
     * without their journal progress.
     *
     * A revision the retry cannot safely step past throws `EXPENSE_REVISION_UNWRITABLE` instead
     * of leaving the caller with a bare PERMISSION_DENIED. That is the application's conservative
     * margin (`now + 295 s`, five seconds under the rules' window), not proof that no legal write
     * exists: a revision inside that last margin could in principle be stepped over, but only by
     * betting on this device's clock offset. Exactly one retry is attempted. A concurrent write
     * that lands *above* the revision the retry is about to write fails the batch closed rather
     * than looping; one that lands at or below it is overwritten, because this is an upsert with
     * last-writer-wins semantics, not a compare-and-swap. Mirrors web commitRestoredExpenses.
     */
    private suspend fun commitRestoredExpenses(
        u: String,
        entries: List<RestoredExpenseWrite>,
        merge: Boolean = true,
        patchBatch: ((WriteBatch) -> Unit)? = null,
    ) {
        val now = System.currentTimeMillis()

        suspend fun writeAll(revisions: Map<String, Long>, clearIdempotencyKey: Set<String>) {
            val batch = firestore.batch()
            for (entry in entries) {
                val payload = buildMap<String, Any> {
                    putAll(entry.payload)
                    if (entry.id in clearIdempotencyKey) put("idempotencyKey", FieldValue.delete())
                    put("updatedAt", revisions[entry.id] ?: now)
                }
                val ref = expDoc(u, entry.id)
                if (merge) batch.set(ref, payload, SetOptions.merge()) else batch.set(ref, payload)
            }
            patchBatch?.invoke(batch)
            batch.commit().await()
        }

        try {
            writeAll(emptyMap(), emptySet())
            return
        } catch (error: FirebaseFirestoreException) {
            if (error.code != FirebaseFirestoreException.Code.PERMISSION_DENIED) throw error
            val storedDocs = readStoredExpenseDocs(u, entries.map { it.id })
            val limit = now + BackupFormat.RESTORE_REVISION_MAX_LEAD_MS -
                BackupFormat.RESTORE_REVISION_LEAD_MARGIN_MS
            val bumped = HashMap<String, Long>()
            val clearIdempotencyKey = HashSet<String>()
            for (entry in entries) {
                val doc = storedDocs[entry.id] ?: continue
                val revision = storedExpenseRevision(doc.get("updatedAt"))
                if (revision != null && revision >= now) {
                    val stepped = BackupFormat.restoredExpenseRevision(now, revision)
                    if (stepped > limit) throw IllegalStateException("EXPENSE_REVISION_UNWRITABLE")
                    bumped[entry.id] = stepped
                }
                if (merge && doc.getString("idempotencyKey") != null && keyedExpenseDiffers(doc, entry.payload)) {
                    clearIdempotencyKey += entry.id
                }
            }
            // Refused for a reason neither revision bumping nor clearing a diverging idempotencyKey
            // can address: surface the original error rather than a second, identical one.
            if (bumped.isEmpty() && clearIdempotencyKey.isEmpty()) throw error
            try {
                writeAll(bumped, clearIdempotencyKey)
            } catch (retryError: FirebaseFirestoreException) {
                // A retry the rules still refuse is the failure the caller already had.
                if (retryError.code == FirebaseFirestoreException.Code.PERMISSION_DENIED) throw error
                throw retryError
            }
        }
    }

    private fun keyedExpenseDiffers(doc: DocumentSnapshot, payload: Map<String, Any>): Boolean {
        val storedAmount = doc.getDouble("amount") ?: Double.NaN
        val nextAmount = (payload["amount"] as? Number)?.toDouble() ?: Double.NaN
        return kotlin.math.abs(storedAmount - nextAmount) >= 0.0001 ||
            doc.getLong("dateMillis") != (payload["dateMillis"] as? Number)?.toLong() ||
            doc.getString("categoryId") != payload["categoryId"] ||
            doc.getString("transactionType") != payload["transactionType"] ||
            doc.getString("note") != payload["note"]
    }

    private suspend fun readStoredExpenseDocs(u: String, ids: List<String>): Map<String, DocumentSnapshot> {
        val docs = HashMap<String, DocumentSnapshot>()
        for (page in ids.chunked(REVISION_QUERY_LIMIT)) {
            if (page.isEmpty()) continue
            val snap = expCol(u)
                .whereIn(FieldPath.documentId(), page)
                .get(Source.SERVER)
                .await()
            for (doc in snap.documents) {
                docs[doc.id] = doc
            }
        }
        return docs
    }

    /** One restored expense: its document id and the allowlisted payload minus `updatedAt`. */
    private data class RestoredExpenseWrite(val id: String, val payload: Map<String, Any>)

    private fun matchesRestoredExpense(
        stored: Map<String, Any>?,
        fields: Map<String, Any>,
        overwrite: Boolean,
    ): Boolean {
        return stored != null && fields.all { (key, value) ->
            val current = stored[key]
            if (!overwrite && (key == "deleted" || key == "deleteFence")) {
                true
            } else if (value is Number && current is Number &&
                (key == "amount" || key == "dateMillis" || key == "categoryCloudId")
            ) {
                if (value is Double || current is Double) current.toDouble() == value.toDouble()
                else current.toLong() == value.toLong()
            } else {
                current == value
            }
        } && if (overwrite) {
            stored.keys.all { it == "updatedAt" || it == "writeFence" || fields.containsKey(it) }
        } else {
            !stored.containsKey("deleted") && !stored.containsKey("deleteFence")
        }
    }

    private suspend fun reconcileRestoreExpenses(
        uid: String,
        direction: String,
        target: List<RestoredExpenseWrite>,
        initialCheckpoint: ReplacePlanner.ExpenseCheckpoint?,
        fenceUpdate: (String, Int?) -> Map<String, Any>,
        faults: ReplacePlanner.ReplaceFaultHooks?,
        capturedIds: List<String>? = null,
    ): ReplacePlanner.ExpenseCheckpoint {
        val merge = direction == "replace"
        val step = "$direction-expenses"
        val journal = restoreOpDoc(uid)
        val ids = target.mapTo(hashSetOf()) { it.id }
        var checkpoint = initialCheckpoint
        var deleteBatches = 0
        var pageIndex = 0
        val pageSize = 400
        while (checkpoint == null || checkpoint.stage == "scan") {
            val page = if (capturedIds != null) {
                val start = pageIndex * pageSize
                capturedIds.subList(start, minOf(start + pageSize, capturedIds.size)).map { it to true }
            } else {
                faults?.beforeIo?.invoke("read", "$direction-expense-page")
                faults?.beforeExpenseRead?.invoke(pageSize)
                val ordered = expCol(uid).orderBy(FieldPath.documentId())
                val paged = checkpoint?.afterId?.let { ordered.startAfter(it) } ?: ordered
                val docs = paged.limit(pageSize.toLong()).get(Source.SERVER).await().documents
                faults?.onExpenseRead?.invoke(docs.size)
                docs.map { it.id to (!merge || expenseFromDoc(it) != null) }
            }
            val extra = page.filter { (id, readable) -> readable && id !in ids }.map { it.first }
            val next = if (page.size == pageSize) {
                ReplacePlanner.ExpenseCheckpoint(direction, "scan", afterId = page.last().first)
            } else {
                if (target.isEmpty()) ReplacePlanner.ExpenseCheckpoint(direction, "done")
                else ReplacePlanner.ExpenseCheckpoint(direction, "upsert", nextBatch = 0)
            }
            if (extra.isNotEmpty()) faults?.beforeIo?.invoke("delete", step)
            faults?.beforeExpenseCommit?.invoke(1, extra.size)
            val batch = firestore.batch()
            for (id in extra) batch.delete(expDoc(uid, id))
            val progressStep = if (merge) "expenses_delete" else "rollback_delete_expenses"
            batch.update(journal, fenceUpdate(progressStep, null) + ("expenseCheckpoint" to expenseCheckpointPayload(next)))
            batch.commit().await()
            faults?.afterExpenseCommit?.invoke(next)
            checkpoint = next
            pageIndex++
            if (extra.isNotEmpty() && ++deleteBatches == faults?.failAfterExpenseDeleteBatch) {
                error("FAULT_INJECTED_AFTER_EXPENSE_DELETE_BATCH")
            }
        }
        if (checkpoint.stage == "done") return checkpoint
        val chunks = RestoreBatches.chunkByCategory(target.sortedBy { it.id }, pageSize) {
            it.payload.getValue("categoryId") as String
        }
        val start = checkNotNull(checkpoint.nextBatch)
        check(start in 0..chunks.size) { "RESTORE_EXPENSE_CHECKPOINT_INVALID" }
        var upsertBatches = 0
        for (index in start until chunks.size) {
            val chunk = chunks[index]
            val remaining = if (capturedIds == null) {
                faults?.beforeIo?.invoke("read", "$direction-expense-targets")
                faults?.beforeExpenseRead?.invoke(chunk.size)
                val stored = readStoredExpenseDocs(uid, chunk.map { it.id })
                faults?.onExpenseRead?.invoke(stored.size)
                chunk.filterNot { matchesRestoredExpense(stored[it.id]?.data, it.payload, overwrite = !merge) }
            } else chunk
            val writes = if (merge) remaining.map {
                it.copy(payload = it.payload + mapOf("deleted" to FieldValue.delete(), "deleteFence" to FieldValue.delete()))
            } else remaining
            val next = if (index + 1 == chunks.size) ReplacePlanner.ExpenseCheckpoint(direction, "done")
                else ReplacePlanner.ExpenseCheckpoint(direction, "upsert", nextBatch = index + 1)
            if (writes.isNotEmpty()) faults?.beforeIo?.invoke("write", step)
            faults?.beforeExpenseCommit?.invoke(writes.size + 1, 0)
            val progressStep = if (merge) "expenses_upsert" else "rollback_expenses"
            commitRestoredExpenses(uid, writes, merge) { batch ->
                batch.update(journal, fenceUpdate(progressStep, index) + ("expenseCheckpoint" to expenseCheckpointPayload(next)))
            }
            faults?.afterExpenseCommit?.invoke(next)
            if (writes.isNotEmpty() && ++upsertBatches == faults?.failAfterExpenseUpsertBatch) {
                error("FAULT_INJECTED_AFTER_EXPENSE_UPSERT_BATCH")
            }
        }
        return ReplacePlanner.ExpenseCheckpoint(direction, "done")
    }

    /**
     * Stored expense revisions, read from the server rather than the cache: the retry exists
     * because the stored value is unknown, and a stale cached copy would answer wrongly.
     */
    private suspend fun readStoredExpenseRevisions(u: String, ids: List<String>): Map<String, Long> {
        val revisions = HashMap<String, Long>()
        for (page in ids.chunked(REVISION_QUERY_LIMIT)) {
            val snap = expCol(u).whereIn(FieldPath.documentId(), page).get(Source.SERVER).await()
            for (doc in snap.documents) {
                storedExpenseRevision(doc.get("updatedAt"))?.let { revisions[doc.id] = it }
            }
        }
        return revisions
    }

    private fun storedExpenseRevision(value: Any?): Long? = when (value) {
        is Long -> value
        is Number -> value.toLong()
        // Builds before updatedAt became a millisecond number wrote a real Timestamp, and the
        // rules still accept both shapes on the same document.
        is com.google.firebase.Timestamp -> value.seconds * 1000L + value.nanoseconds / 1_000_000L
        is java.util.Date -> value.time
        else -> null
    }

    suspend fun planReplace(backup: BackupFormat.ParsedBackup): Result<ReplacePlanner.ReplacePlan> = runSuspendCatching {
        val u = uid() ?: throw IllegalStateException("Not signed in")
        val catSnap = catCol(u).get().await()
        val currentCategories = catSnap.documents.mapNotNull { categoryFromDoc(it) }

        val prefDoc = settingsPrefsDoc(u).get().await()
        val currentPrefs = if (prefDoc.exists()) {
            SyncedPreferences(
                currency = prefDoc.getString("currency") ?: "EUR",
                locale = prefDoc.getString("locale") ?: "en",
                themeMode = prefDoc.getString("themeMode") ?: "system",
                onboardingComplete = prefDoc.getBoolean("onboardingComplete") ?: true,
                dailyReminder = prefDoc.getBoolean("dailyReminder") ?: true,
                reminderHour = (prefDoc.getLong("reminderHour") ?: 19L).toInt(),
                reminderMinute = (prefDoc.getLong("reminderMinute") ?: 0L).toInt(),
                analyticsPeriod = prefDoc.getString("analyticsPeriod") ?: "this_month",
                monthlyBudget = prefDoc.getDouble("monthlyBudget"),
                updatedAt = prefDoc.getLong("updatedAt") ?: System.currentTimeMillis(),
            )
        } else null

        ReplacePlanner.planReplace(
            currentExpenses = emptyList(),
            currentCategories = currentCategories,
            currentPreferences = currentPrefs,
            backup = backup,
        )
    }

    suspend fun getRestoreOperation(expectedUid: String? = null): ReplacePlanner.RestoreOperationDoc? {
        val u = expectedUid ?: uid() ?: return null
        return parseRestoreOperation(restoreOpDoc(u).get().await(), u)
    }

    private fun parseRestoreOperation(snap: DocumentSnapshot, u: String): ReplacePlanner.RestoreOperationDoc? {
        if (!snap.exists()) return null
        val phaseStr = snap.getString("phase") ?: return null
        val phase = try {
            ReplacePlanner.RestorePhase.valueOf(phaseStr)
        } catch (_: Exception) {
            return null
        }
        val countsMap = snap.get("plannedCounts") as? Map<*, *>
        val plannedCounts = if (countsMap != null) {
            ReplacePlanner.PlannedCounts(
                backupExpenseCount = (countsMap["backupExpenseCount"] as? Number)?.toInt() ?: 0,
                backupCategoryCount = (countsMap["backupCategoryCount"] as? Number)?.toInt() ?: 0,
                expensesToUpsertCount = (countsMap["expensesToUpsertCount"] as? Number)?.toInt() ?: 0,
                expensesToDeleteCount = (countsMap["expensesToDeleteCount"] as? Number)?.toInt() ?: 0,
                categoriesToUpsertCount = (countsMap["categoriesToUpsertCount"] as? Number)?.toInt() ?: 0,
                categoriesPreservedCount = (countsMap["categoriesPreservedCount"] as? Number)?.toInt() ?: 0,
            )
        } else null

        val progressMap = snap.get("progress") as? Map<*, *>
        val progress = if (progressMap != null) {
            ReplacePlanner.RestoreJournalProgress(
                step = progressMap["step"] as? String,
                batchIndex = (progressMap["batchIndex"] as? Number)?.toInt(),
                totalBatches = (progressMap["totalBatches"] as? Number)?.toInt(),
                lastProcessedId = progressMap["lastProcessedId"] as? String,
                leaseHolder = progressMap["leaseHolder"] as? String,
                leaseExpiresAt = (progressMap["leaseExpiresAt"] as? Number)?.toLong(),
                fencingToken = (progressMap["fencingToken"] as? Number)?.toLong(),
            )
        } else null

        val snapMetaMap = snap.get("snapshotMeta") as? Map<*, *>
        val snapshotMeta = if (snapMetaMap != null) {
            ReplacePlanner.SnapshotMeta(
                chunkCount = (snapMetaMap["chunkCount"] as? Number)?.toInt() ?: 1,
                totalExpenses = (snapMetaMap["totalExpenses"] as? Number)?.toInt() ?: 0,
                totalCategories = (snapMetaMap["totalCategories"] as? Number)?.toInt() ?: 0,
                receiptChunkCount = (snapMetaMap["receiptChunkCount"] as? Number)?.toInt(),
                totalReceipts = (snapMetaMap["totalReceipts"] as? Number)?.toInt(),
            )
        } else null

        return ReplacePlanner.RestoreOperationDoc(
            operationId = snap.getString("operationId") ?: "",
            ownerUid = snap.getString("ownerUid") ?: u,
            mode = snap.getString("mode") ?: "replace",
            backupFingerprint = snap.getString("backupFingerprint") ?: "",
            phase = phase,
            createdAt = snap.getLong("createdAt") ?: 0L,
            updatedAt = snap.getLong("updatedAt") ?: 0L,
            plannedCounts = plannedCounts,
            progress = progress,
            snapshotMeta = snapshotMeta,
            error = snap.getString("error"),
            failedFromPhase = snap.getString("failedFromPhase")?.let {
                try { ReplacePlanner.RestorePhase.valueOf(it) } catch (_: Exception) { null }
            },
            initiatorPlatform = snap.getString("initiatorPlatform") ?: "android",
            dismissed = snap.getBoolean("dismissed") == true,
            captureCheckpoint = snap.getString("captureCheckpoint.stage")?.let { stage ->
                fun count(field: String) = checkNotNull(snap.getLong("captureCheckpoint.$field")).toInt()
                ReplacePlanner.CaptureCheckpoint(stage, snap.getString("captureCheckpoint.afterId"),
                    count("expenseChunks"), count("expenseRows"), count("receiptChunks"), count("receiptRows"),
                    count("tail"), count("nextHeader"))
            },
            expenseCheckpoint = snap.getString("expenseCheckpoint.direction")?.let { direction ->
                ReplacePlanner.ExpenseCheckpoint(
                    direction,
                    checkNotNull(snap.getString("expenseCheckpoint.stage")),
                    snap.getString("expenseCheckpoint.afterId"),
                    snap.getLong("expenseCheckpoint.nextBatch")?.toInt(),
                )
            },
        )
    }

    private suspend fun setRestoreOperation(u: String, op: ReplacePlanner.RestoreOperationDoc) {
        restoreOpDoc(u).set(restoreOperationPayload(op)).await()
    }

    private suspend fun recordRestoreFailure(u: String, failure: ReplacePlanner.RestoreOperationDoc) {
        val journal = restoreOpDoc(u)
        firestore.runTransaction { tx ->
            val current = parseRestoreOperation(tx.get(journal), u) ?: return@runTransaction
            if (current.operationId != failure.operationId ||
                current.phase == ReplacePlanner.RestorePhase.COMPLETED ||
                current.phase == ReplacePlanner.RestorePhase.ROLLED_BACK ||
                current.progress?.leaseHolder != failure.progress?.leaseHolder ||
                current.progress?.fencingToken != failure.progress?.fencingToken
            ) return@runTransaction
            tx.set(journal, restoreOperationPayload(failure.copy(
                updatedAt = maxOf(failure.updatedAt, current.updatedAt + 1),
                expenseCheckpoint = current.expenseCheckpoint,
                snapshotMeta = current.snapshotMeta ?: failure.snapshotMeta,
                captureCheckpoint = current.captureCheckpoint.takeUnless { failure.phase == ReplacePlanner.RestorePhase.ROLLED_BACK },
            )))
        }.await()
    }

    private fun expenseCheckpointPayload(checkpoint: ReplacePlanner.ExpenseCheckpoint): Map<String, Any> = buildMap {
        put("direction", checkpoint.direction)
        put("stage", checkpoint.stage)
        checkpoint.afterId?.let { put("afterId", it) }
        checkpoint.nextBatch?.let { put("nextBatch", it) }
    }

    private fun restoreOperationPayload(op: ReplacePlanner.RestoreOperationDoc): Map<String, Any?> =
        buildMap {
            put("operationId", op.operationId)
            put("ownerUid", op.ownerUid)
            put("mode", op.mode)
            put("backupFingerprint", op.backupFingerprint)
            put("phase", op.phase.name)
            put("createdAt", op.createdAt)
            put("updatedAt", op.updatedAt)
            put("initiatorPlatform", op.initiatorPlatform)
            if (op.dismissed) put("dismissed", true)
            op.expenseCheckpoint?.let { put("expenseCheckpoint", expenseCheckpointPayload(it)) }
            op.captureCheckpoint?.let { put("captureCheckpoint", capturePayload(it)) }
            op.error?.let { put("error", it.take(500)) }
            op.failedFromPhase?.let { put("failedFromPhase", it.name) }
            op.plannedCounts?.let { counts ->
                put(
                    "plannedCounts",
                    mapOf(
                        "backupExpenseCount" to counts.backupExpenseCount,
                        "backupCategoryCount" to counts.backupCategoryCount,
                        "expensesToUpsertCount" to counts.expensesToUpsertCount,
                        "expensesToDeleteCount" to counts.expensesToDeleteCount,
                        "categoriesToUpsertCount" to counts.categoriesToUpsertCount,
                        "categoriesPreservedCount" to counts.categoriesPreservedCount,
                    ),
                )
            }
            op.progress?.let { prog ->
                put(
                    "progress",
                    buildMap<String, Any?> {
                        prog.step?.let { put("step", it) }
                        prog.batchIndex?.let { put("batchIndex", it) }
                        prog.totalBatches?.let { put("totalBatches", it) }
                        prog.lastProcessedId?.let { put("lastProcessedId", it) }
                        prog.leaseHolder?.let { put("leaseHolder", it) }
                        prog.leaseExpiresAt?.let { put("leaseExpiresAt", it) }
                        prog.fencingToken?.let { put("fencingToken", it) }
                    },
                )
            }
            op.snapshotMeta?.let { meta ->
                put(
                    "snapshotMeta",
                    buildMap {
                        put("chunkCount", meta.chunkCount)
                        put("totalExpenses", meta.totalExpenses)
                        put("totalCategories", meta.totalCategories)
                        meta.receiptChunkCount?.let { put("receiptChunkCount", it) }
                        meta.totalReceipts?.let { put("totalReceipts", it) }
                    },
                )
            }
        }

    private suspend fun finishRestore(
        uid: String,
        terminal: ReplacePlanner.RestoreOperationDoc,
        preferences: SyncedPreferences?,
    ): SyncedPreferences? {
        val operationRef = restoreOpDoc(uid)
        val prefRef = settingsPrefsDoc(uid)
        return firestore.runTransaction { transaction ->
            val current = transaction.get(operationRef)
            val completing = terminal.phase == ReplacePlanner.RestorePhase.COMPLETED
            val expectedPhase = if (completing) "VERIFYING" else "ROLLING_BACK"
            check(
                current.getString("operationId") == terminal.operationId &&
                    current.getString("phase") == expectedPhase &&
                    current.getString("progress.leaseHolder") == terminal.progress?.leaseHolder &&
                    current.getLong("progress.fencingToken") == terminal.progress?.fencingToken,
            ) { "LEASE_LOST" }
            val live = transaction.get(prefRef)
            val now = System.currentTimeMillis()
            val restored = preferences?.let { prefs ->
                val updatedAt = BackupFormat.writablePreferencesRevision(
                    if (completing) prefs.updatedAt - 1L else prefs.updatedAt,
                    live.getLong("updatedAt"),
                    now,
                ) ?: error("PREFERENCES_REVISION_UNWRITABLE")
                prefs.copy(
                    monthlyBudget = prefs.monthlyBudget?.let(CurrencyUtils::roundAmount),
                    updatedAt = updatedAt,
                )
            }
            if (restored != null) {
                val payload = mapOf(
                    "currency" to restored.currency,
                    "locale" to restored.locale,
                    "themeMode" to restored.themeMode,
                    "onboardingComplete" to restored.onboardingComplete,
                    "dailyReminder" to restored.dailyReminder,
                    "reminderHour" to restored.reminderHour,
                    "reminderMinute" to restored.reminderMinute,
                    "analyticsPeriod" to restored.analyticsPeriod,
                    "monthlyBudget" to restored.monthlyBudget,
                    "updatedAt" to restored.updatedAt,
                )
                if (completing) transaction.set(prefRef, payload, SetOptions.merge())
                else transaction.set(prefRef, payload)
            } else if (live.exists()) {
                transaction.delete(prefRef)
            }
            transaction.set(
                operationRef,
                restoreOperationPayload(terminal.copy(
                    expenseCheckpoint = parseRestoreOperation(current, uid)?.expenseCheckpoint,
                    updatedAt = maxOf(now, (current.getLong("updatedAt") ?: 0L) + 1L, terminal.updatedAt),
                    progress = terminal.progress?.copy(leaseExpiresAt = now + 60_000L),
                )),
            )
            restored
        }.await()
    }

    private suspend fun deleteSafetySnapshot(u: String) {
        // Snapshot payloads can be hundreds of KiB per document.
        val pageSize = 20L
        val page = snapshotCol(u).limit(pageSize)
        while (true) {
            val snapshot = page.get(Source.SERVER).await()
            if (snapshot.isEmpty) return
            val batch = firestore.batch()
            snapshot.documents.forEach { batch.delete(it.reference) }
            batch.commit().await()
            if (snapshot.size() < pageSize) return
        }
    }

    private suspend fun acquireRecoveryLease(
        expectedUid: String,
        holderId: String,
        isResume: Boolean,
        targetPhase: ReplacePlanner.RestorePhase,
        fingerprint: String,
        expectedOperationId: String? = null,
        legacyFingerprint: String? = null,
        beforeRollbackClaim: (suspend (ReplacePlanner.RestoreOperationDoc) -> Unit)? = null,
    ): ReplacePlanner.RestoreOperationDoc {
        val opRef = restoreOpDoc(expectedUid)
        // Honor SDK offline mode before starting a transaction.
        val observed = parseRestoreOperation(opRef.get(Source.SERVER).await(), expectedUid)
        if (observed != null && beforeRollbackClaim != null) {
            check(observed.operationId == expectedOperationId) { "SNAPSHOT_OPERATION_MISMATCH" }
            beforeRollbackClaim(observed)
        }
        return firestore.runTransaction { tx ->
            val snap = tx.get(opRef)
            val now = System.currentTimeMillis()
            var fencingToken = 1L
            var existingOp: ReplacePlanner.RestoreOperationDoc? = null
            var operationId = "replace_${now}_${UUID.randomUUID().toString().take(6)}"

            if (snap.exists()) {
                existingOp = checkNotNull(parseRestoreOperation(snap, expectedUid)) { "RESTORE_OPERATION_CHANGED" }
                val isInFlight = existingOp.phase != ReplacePlanner.RestorePhase.COMPLETED &&
                    existingOp.phase != ReplacePlanner.RestorePhase.ROLLED_BACK
                val currentHolder = existingOp.progress?.leaseHolder
                val expiresAt = existingOp.progress?.leaseExpiresAt ?: 0L
                fencingToken = (existingOp.progress?.fencingToken ?: 0L) + 1L

                if (!isResume && isInFlight) {
                    if (currentHolder != null && currentHolder != holderId && expiresAt > now) {
                        throw IllegalStateException("CONCURRENT_OPERATION_LEASE_ACTIVE: Another client is actively processing this restore operation")
                    }
                    throw IllegalStateException("UNRESOLVED_RESTORE_OPERATION: ${existingOp.phase}")
                }

                if (isInFlight) {
                    if (currentHolder != null && currentHolder != holderId && expiresAt > now) {
                        throw IllegalStateException("CONCURRENT_OPERATION_LEASE_ACTIVE: Another client is actively processing this restore operation")
                    }
                    operationId = existingOp.operationId
                }
            }
            if (isResume) {
                check(existingOp != null &&
                    existingOp.phase != ReplacePlanner.RestorePhase.COMPLETED &&
                    existingOp.phase != ReplacePlanner.RestorePhase.ROLLED_BACK &&
                    (expectedOperationId == null || existingOp.operationId == expectedOperationId) &&
                    (existingOp.backupFingerprint == fingerprint || existingOp.backupFingerprint == legacyFingerprint)
                ) { "RESTORE_OPERATION_CHANGED" }
                check(existingOp.initiatorPlatform == "android") {
                    "RESTORE_ORIGIN_PLATFORM_REQUIRED"
                }
                check(existingOp.error?.startsWith("SNAPSHOT_SOURCE_COUNT_MISMATCH:") != true) {
                    existingOp.error.orEmpty()
                }
            }
            if (targetPhase == ReplacePlanner.RestorePhase.ROLLING_BACK) {
                check(existingOp?.snapshotMeta != null) { "SNAPSHOT_NOT_FOUND" }
            }
            if (beforeRollbackClaim != null) {
                // A sealed ledger mutation and its journal update commit together.
                check(observed != null && existingOp != null && observed.operationId == existingOp.operationId &&
                    observed.updatedAt == existingOp.updatedAt && observed.phase == existingOp.phase &&
                    observed.progress?.fencingToken == existingOp.progress?.fencingToken) { "RESTORE_OPERATION_CHANGED" }
            }
            val claimed = ReplacePlanner.RestoreOperationDoc(
                operationId = operationId,
                ownerUid = expectedUid,
                backupFingerprint = fingerprint,
                phase = targetPhase,
                createdAt = if (isResume) existingOp!!.createdAt else now,
                updatedAt = maxOf(now, (existingOp?.updatedAt ?: 0L) + 1L),
                snapshotMeta = if (isResume) existingOp?.snapshotMeta else null,
                captureCheckpoint = existingOp?.captureCheckpoint.takeIf { isResume },
                expenseCheckpoint = existingOp?.expenseCheckpoint?.takeIf {
                    isResume && existingOp.snapshotMeta != null && existingOp.backupFingerprint == fingerprint &&
                        (targetPhase == ReplacePlanner.RestorePhase.ROLLING_BACK || it.direction == "replace")
                },
                progress = ReplacePlanner.RestoreJournalProgress(
                    step = ReplacePlanner.CAPTURING_SNAPSHOT.takeIf {
                        targetPhase == ReplacePlanner.RestorePhase.PREPARING
                    },
                    leaseHolder = holderId,
                    // Capture must hold a continuous fence across the authoritative ledger read.
                    leaseExpiresAt = now + if (targetPhase == ReplacePlanner.RestorePhase.PREPARING &&
                        (!isResume || existingOp?.snapshotMeta == null)
                    ) CAPTURE_LEASE_DURATION_MS else 60_000L,
                    fencingToken = fencingToken,
                ),
            )
            tx.set(opRef, restoreOperationPayload(claimed))
            claimed
        }.await()
    }

    private suspend fun cancelSnapshotCapture(expectedUid: String, operationId: String) {
        val opRef = restoreOpDoc(expectedUid)
        firestore.runTransaction { tx ->
            val current = tx.get(opRef)
            val phase = current.getString("phase")
            check(current.getString("operationId") == operationId && current.get("snapshotMeta") == null &&
                current.getString("progress.step") == ReplacePlanner.CAPTURING_SNAPSHOT &&
                (phase == "PREPARING" || (phase == "FAILED_RECOVERABLE" &&
                    current.getString("failedFromPhase") == "PREPARING"))
            ) { "RESTORE_OPERATION_CHANGED" }
            val now = System.currentTimeMillis()
            check((current.getLong("progress.leaseExpiresAt") ?: 0L) < now) {
                "CONCURRENT_OPERATION_LEASE_ACTIVE"
            }
            tx.update(opRef, mapOf(
                "phase" to "ROLLED_BACK",
                "captureCheckpoint" to FieldValue.delete(),
                "updatedAt" to maxOf(now, (current.getLong("updatedAt") ?: 0L) + 1L),
            ))
        }.await()
    }

    private suspend fun verifyAndRenewRecoveryLease(
        expectedUid: String,
        holderId: String,
        fencingToken: Long,
    ) {
        val opRef = restoreOpDoc(expectedUid)
        firestore.runTransaction { tx ->
            val snap = tx.get(opRef)
            check(snap.getString("progress.leaseHolder") == holderId) { "LEASE_LOST" }
            check(snap.getLong("progress.fencingToken") == fencingToken) { "FENCING_TOKEN_MISMATCH" }
            // Lease heartbeats must not advance the revision used to fence financial batches.
            tx.update(opRef, "progress.leaseExpiresAt", System.currentTimeMillis() + 60_000L)
        }.await()
    }

    private fun capturePayload(cursor: ReplacePlanner.CaptureCheckpoint): Map<String, Any> = buildMap {
        put("stage", cursor.stage)
        cursor.afterId?.let { put("afterId", it) }
        put("expenseChunks", cursor.expenseChunks)
        put("expenseRows", cursor.expenseRows)
        put("receiptChunks", cursor.receiptChunks)
        put("receiptRows", cursor.receiptRows)
        put("tail", cursor.tail)
        put("nextHeader", cursor.nextHeader)
    }

    private fun snapshotExpenseFields(data: Map<String, Any?>): Map<String, Any> {
        val key = data["idempotencyKey"] as? String
        return legacyExpenseFields(data) + if (key == null) emptyMap() else mapOf("idempotencyKey" to key)
    }

    private fun captureExpense(
        doc: DocumentSnapshot, now: Long, categories: Map<String, Category>,
    ): Map<String, Any?> {
        val data = doc.data.orEmpty()
        fun reject(field: String): Nothing = error("SNAPSHOT_UNSUPPORTED_EXPENSE: ${doc.id} ($field)")
        val knownFields = setOf("id", "amount", "dateMillis", "categoryId", "note", "transactionType",
            "updatedAt", "deleted", "idempotencyKey", "cloudId", "categoryCloudId", "receiptImagePath",
            "deleteFence", "writeFence")
        data.keys.firstOrNull { it !in knownFields }?.let(::reject)
        val amount = (data["amount"] as? Number)?.toDouble() ?: reject("amount")
        if (!amount.isFinite() || amount <= 0.0 || amount >= 1e9 ||
            (amount * 100).roundToLong() / 100.0 != amount) reject("amount")
        val date = data["dateMillis"] as? Number ?: reject("dateMillis")
        if (date.toLong() !in 946684800000L until 4102444800000L || date.toDouble() != date.toLong().toDouble()) {
            reject("dateMillis")
        }
        val categoryId = data["categoryId"] as? String ?: reject("categoryId")
        if (categoryId.isBlank() || categoryId.length >= 64) reject("categoryId")
        val type = data["transactionType"]
        if (type != "expense" && type != "income" && type != "transfer") reject("transactionType")
        val category = categories[categoryId]
        if (category == null || category.migrationState != null ||
            (categoryId != "0" && category.transactionType != type)) reject("category reference")
        val note = data["note"] as? String ?: reject("note")
        if (note.length > 2000) reject("note")
        if ("deleted" in data && data["deleted"] !is Boolean) reject("deleted")
        for ((key, max) in listOf("idempotencyKey" to 127, "cloudId" to 127, "receiptImagePath" to 511)) {
            if (key !in data || (key == "receiptImagePath" && data[key] == null)) continue
            val value = data[key] as? String ?: reject(key)
            if (value.isBlank() || value.length > max) reject(key)
        }
        val legacyCategory = data["categoryCloudId"]
        if (legacyCategory != null && !(legacyCategory is String && legacyCategory.length < 128) &&
            !(legacyCategory is Number && legacyCategory.toDouble().isFinite())) reject("categoryCloudId")
        val revision = storedExpenseRevision(data["updatedAt"])
        if ("updatedAt" in data && (revision == null || revision < 1 || revision > now + 300_000L)) reject("updatedAt")
        if (doc.id.isBlank() || doc.id.length > 64) reject("id")
        return data - setOf("deleteFence", "writeFence") + mapOf("id" to doc.id, "updatedAt" to (revision ?: now))
    }

    private suspend fun assertSnapshotSourceCounts(u: String, expenses: Int?, receipts: Int?) {
        if (expenses != null) {
            val count = expCol(u).count().get(com.google.firebase.firestore.AggregateSource.SERVER).await().count
            check(count == expenses.toLong()) { "SNAPSHOT_SOURCE_COUNT_MISMATCH: expenses" }
        }
        if (receipts != null) {
            val source = expCol(u).parent!!.collection(FirestorePaths.OCCURRENCES_COLLECTION)
            val count = source.count().get(com.google.firebase.firestore.AggregateSource.SERVER).await().count
            check(count == receipts.toLong()) { "SNAPSHOT_SOURCE_COUNT_MISMATCH: recurring receipts" }
        }
    }

    private suspend fun captureSafetySnapshot(
        operation: ReplacePlanner.RestoreOperationDoc,
        categories: List<Category>,
        categoryRevisions: Map<String, Long?>,
        preferences: SyncedPreferences?,
        fence: () -> Map<String, Any>,
        faults: ReplacePlanner.ReplaceFaultHooks?,
        capturedIds: MutableList<String>?,
    ): ReplacePlanner.SnapshotMeta {
        val u = operation.ownerUid
        val operationId = operation.operationId
        val journal = restoreOpDoc(u)
        val metaRef = snapshotDoc(u, "meta")
        val base = mapOf("operationId" to operationId, "ownerUid" to u, "createdAt" to operation.createdAt)
        val categoriesById = categories.associateBy { it.id }
        suspend fun commit(
            cursor: ReplacePlanner.CaptureCheckpoint?,
            seal: ReplacePlanner.SnapshotMeta? = null,
            write: (Transaction) -> Unit,
        ) {
            val patch = fence()
            firestore.runTransaction { tx ->
                val current = tx.get(journal)
                check(current.getString("operationId") == operationId && current.getString("phase") == "PREPARING" &&
                    current.getString("progress.leaseHolder") == operation.progress?.leaseHolder &&
                    current.getLong("progress.fencingToken") == operation.progress?.fencingToken) { "LEASE_LOST" }
                write(tx)
                val checkpoint = cursor?.let(::capturePayload) ?: FieldValue.delete()
                val state = if (seal == null) emptyMap() else mapOf(
                    "phase" to "SNAPSHOT_READY", "snapshotMeta" to checkNotNull(restoreOperationPayload(operation.copy(snapshotMeta = seal))["snapshotMeta"]),
                )
                tx.update(journal, patch + ("captureCheckpoint" to checkpoint) + state)
            }.await()
        }
        var cursor = operation.captureCheckpoint ?: run {
            val budgetSnapshot = budgetCol(u).get(Source.SERVER).await()
            check(!budgetSnapshot.metadata.hasPendingWrites()) { "SNAPSHOT_SOURCE_PENDING_WRITES" }
            val budgets = budgetSnapshot.documents.map { doc ->
                val data = doc.data.orEmpty()
                val budget = runCatching { SafetySnapshot.budgets(mapOf(
                    "categoryBudgets" to listOf(data + ("categoryId" to doc.id)),
                ))?.single() }.getOrNull()
                val category = categoriesById[doc.id]
                check(data.size == 3 && budget?.valid() == true &&
                    (budget.monthlyLimit * 100).roundToLong() / 100.0 == budget.monthlyLimit &&
                    category?.transactionType == "expense" && category.migrationState == null) {
                    "SNAPSHOT_UNSUPPORTED_BUDGET: ${doc.id}"
                }
                data + ("categoryId" to doc.id)
            }
            val templateSnapshot = expCol(u).parent!!.collection(FirestorePaths.RECURRING_COLLECTION)
                .get(Source.SERVER).await()
            check(!templateSnapshot.metadata.hasPendingWrites()) { "SNAPSHOT_SOURCE_PENDING_WRITES" }
            val templates = templateSnapshot.documents.map { doc ->
                    val data = doc.data.orEmpty()
                    val template = runCatching { RecurringTemplate.from(doc.id, data) }.getOrNull()
                    val category = template?.let { categoriesById[it.categoryId] }
                    check(template != null && template.valid() && data.keys == template.payload().keys &&
                        listOf("interval", "nextIndex", "createdAt", "updatedAt").all { data[it] is Long } &&
                        category != null && category.transactionType == template.transactionType &&
                        category.migrationState == null) { "SNAPSHOT_UNSUPPORTED_TEMPLATE: ${doc.id}" }
                    data + ("id" to doc.id)
                }
            val payload = buildMap<String, Any?> {
                putAll(base)
                put("chunkCount", 0)
                put("receiptChunkCount", 0)
                put("totalExpenses", 0)
                put("totalReceipts", 0)
                put("totalCategories", categories.size)
                put("categoryBudgets", budgets)
                put("recurringTemplates", templates)
                put(
                    "preferences",
                    preferences?.let {
                        buildMap<String, Any?> {
                            put("currency", it.currency)
                            put("locale", it.locale)
                            put("themeMode", it.themeMode)
                            put("onboardingComplete", it.onboardingComplete)
                            put("dailyReminder", it.dailyReminder)
                            put("reminderHour", it.reminderHour)
                            put("reminderMinute", it.reminderMinute)
                            put("analyticsPeriod", it.analyticsPeriod)
                            put("monthlyBudget", it.monthlyBudget)
                            put("updatedAt", it.updatedAt)
                        }
                    } ?: emptyMap<String, Any>(),
                )
                put(
                    "categories",
                    categories.map { c ->
                        mapOf(
                            "id" to c.id,
                            "name" to c.name,
                            "iconName" to c.iconName,
                            "colorInt" to c.colorInt.toLong(),
                            "transactionType" to c.transactionType,
                            "sortOrder" to c.sortOrder.toLong(),
                            "updatedAt" to (categoryRevisions[c.id] ?: operation.createdAt),
                        )
                    },
                )
            }
            checkSnapshotPayload(payload)
            ReplacePlanner.CaptureCheckpoint().also { initial -> commit(initial) { tx -> tx.set(metaRef, payload) } }
        }
        var tail = emptyList<Map<String, Any?>>()
        if (cursor.tail > 0 && cursor.stage != "finalize") {
            val expense = cursor.stage == "expenses"
            val index = if (expense) cursor.expenseChunks - 1 else cursor.receiptChunks - 1
            val name = if (expense) "chunk_$index" else "receipt_chunk_$index"
            val pending = snapshotDoc(u, name).get(Source.SERVER).await()
            @Suppress("UNCHECKED_CAST")
            val stored = pending.get(if (expense) "expenses" else "recurringReceipts") as? List<Map<String, Any?>>
            check(pending.getString("operationId") == operationId && stored?.size == cursor.tail) { "SNAPSHOT_CHUNK_MISSING_OR_CHANGED" }
            tail = checkNotNull(stored)
        }
        while (cursor.stage != "finalize") {
            val expense = cursor.stage == "expenses"
            val name = if (expense) "chunk_" else "receipt_chunk_"
            val field = if (expense) "expenses" else "recurringReceipts"
            val count = if (expense) cursor.expenseChunks else cursor.receiptChunks
            val source = if (expense) expCol(u) else expCol(u).parent!!.collection(FirestorePaths.OCCURRENCES_COLLECTION)
            faults?.beforeCapturePage?.invoke(cursor.stage, cursor.afterId)
            val ordered = source.orderBy(FieldPath.documentId())
            val query = cursor.afterId?.let { ordered.startAfter(it) } ?: ordered
            val page = query.limit(SNAPSHOT_CHUNK_SIZE.toLong()).get(Source.SERVER).await()
            check(!page.metadata.hasPendingWrites()) { "SNAPSHOT_SOURCE_PENDING_WRITES" }
            val docs = page.documents
            val rows = if (expense) {
                faults?.onExpenseRead?.invoke(docs.size)
                docs.map { doc ->
                    captureExpense(doc, operation.createdAt, categoriesById).also { capturedIds?.add(doc.id) }
                }
            } else docs.map { receipt ->
                val data = receipt.data.orEmpty()
                val row = data + ("id" to receipt.id)
                val valid = runCatching {
                    data.size == 4 && SafetySnapshot.receipts(listOf(row), "capture").single().provesIdentity()
                }.getOrDefault(false)
                check(valid) { "SNAPSHOT_UNSUPPORTED_RECEIPT: ${receipt.id}" }
                row
            }
            val start = count - if (tail.isEmpty()) 0 else 1
            val payload = base + mapOf("chunkIndex" to 0, "chunkCount" to 0, field to emptyList<Any>())
            val done = docs.size < SNAPSHOT_CHUNK_SIZE
            val packed = when {
                rows.isNotEmpty() -> packSnapshotChunks(tail + rows, payload)
                expense && done && count == 0 -> listOf(emptyList())
                else -> emptyList()
            }
            val written = if (packed.isEmpty()) count else start + packed.size
            check(written <= MAX_SNAPSHOT_CHUNKS) { "SNAPSHOT_TOO_LARGE" }
            if (packed.isNotEmpty()) tail = packed.last().takeIf { it.size < SNAPSHOT_CHUNK_SIZE }.orEmpty()
            cursor = cursor.copy(
                stage = if (!done) cursor.stage else if (expense) "receipts" else "finalize",
                afterId = docs.lastOrNull()?.id.takeUnless { done }, tail = if (done) 0 else tail.size,
                expenseChunks = if (expense) written else cursor.expenseChunks,
                expenseRows = cursor.expenseRows + if (expense) rows.size else 0,
                receiptChunks = if (expense) cursor.receiptChunks else written,
                receiptRows = cursor.receiptRows + if (expense) 0 else rows.size,
            )
            commit(cursor) { tx ->
                for ((offset, chunk) in packed.withIndex()) {
                    val index = start + offset
                    tx.set(snapshotDoc(u, name + index), payload + mapOf("chunkIndex" to index, field to chunk))
                }
            }
            faults?.afterCapturePage?.invoke(cursor)
            if (done) tail = emptyList()
        }
        val expenseChunks = cursor.expenseChunks
        val receiptChunks = cursor.receiptChunks
        val headers = expenseChunks + receiptChunks
        while (cursor.nextHeader < headers) {
            val start = cursor.nextHeader
            val end = minOf(start + 20, headers)
            cursor = cursor.copy(nextHeader = end)
            commit(cursor) { tx ->
                for (index in start until end) {
                    val expense = index < expenseChunks
                    val name = if (expense) "chunk_$index" else "receipt_chunk_${index - expenseChunks}"
                    tx.update(snapshotDoc(u, name), "chunkCount", if (expense) expenseChunks else receiptChunks)
                }
            }
            faults?.afterCapturePage?.invoke(cursor)
        }
        val result = ReplacePlanner.SnapshotMeta(expenseChunks, cursor.expenseRows, categories.size, receiptChunks, cursor.receiptRows)
        // The server aggregate includes documents hidden by local pending deletes.
        assertSnapshotSourceCounts(u, result.totalExpenses, result.totalReceipts)
        commit(null, result) { tx -> tx.update(metaRef, mapOf(
            "chunkCount" to expenseChunks, "receiptChunkCount" to receiptChunks, "totalExpenses" to result.totalExpenses,
            "totalReceipts" to cursor.receiptRows, "totalCategories" to result.totalCategories,
        )) }
        return result
    }

    private data class SnapshotData(
        val operationId: String,
        val expenses: List<Expense>,
        val expenseLegacyFields: Map<String, Map<String, Any>>,
        val categories: List<Category>,
        val preferences: SyncedPreferences?,
        val categoryBudgets: List<com.aus.ausgegeben.data.entity.CategoryBudget>?,
        val recurringTemplates: List<RecurringTemplate>?,
        val recurringReceipts: List<OccurrenceReceipt>?,
    )

    private suspend fun readSafetySnapshotMeta(uid: String): Map<String, Any> {
        val meta = snapshotDoc(uid, "meta").get(Source.SERVER).await()
        check(meta.exists()) { "SNAPSHOT_NOT_FOUND" }
        return meta.data.orEmpty()
    }

    /**
     * Reads the safety snapshot back as authoritative state for a rollback (AUD-006).
     *
     * Every field goes through [SafetySnapshot], which is strict and fail-closed: a malformed
     * row throws `SNAPSHOT_INVALID: <path>` instead of being defaulted or dropped, because the
     * rollback writes what it reads back as the account's state (and deletes templates and
     * expenses that are not in it). The declared totals in the metadata are cross-checked
     * against what was actually read, so a truncated or mis-read chunk cannot silently shrink
     * the recovery set.
     */
    private suspend fun readSafetySnapshot(u: String, expected: ReplacePlanner.SnapshotMeta?): SnapshotData {
        val meta = readSafetySnapshotMeta(u)
        if (com.aus.ausgegeben.util.SafetySnapshotV2.snapshotFormatVersion(meta) == 2) {
            val v2 = com.aus.ausgegeben.util.SafetySnapshotV2.readSnapshotV2(
                meta = meta,
                loadChunk = { docId ->
                    val snap = snapshotDoc(u, docId).get(Source.SERVER).await()
                    if (snap.exists()) snap.data.orEmpty() else null
                },
                legacyOf = ::snapshotExpenseFields,
                expected = expected,
            )
            return SnapshotData(
                categoryBudgets = v2.categoryBudgets,
                recurringTemplates = v2.recurringTemplates,
                recurringReceipts = v2.recurringReceipts,
                operationId = v2.operationId,
                expenses = v2.expenses,
                expenseLegacyFields = v2.expenseLegacyFields,
                categories = v2.categories,
                preferences = v2.preferences,
            )
        }
        val operationId = SafetySnapshot.operationId(meta)
        val chunkCount = SafetySnapshot.chunkCount(meta, "chunkCount")
        SafetySnapshot.requireCount(expected?.chunkCount, chunkCount, "meta.chunkCount")

        val categories = SafetySnapshot.categories(meta)
        SafetySnapshot.requireCount(
            SafetySnapshot.declaredCount(meta, "totalCategories"), categories.size, "meta.totalCategories",
        )
        val preferences = SafetySnapshot.preferences(meta)

        val expenses = mutableListOf<Expense>()
        val expenseLegacyFields = mutableMapOf<String, Map<String, Any>>()
        for (i in 0 until chunkCount) {
            val chunkSnap = snapshotDoc(u, "chunk_$i").get(Source.SERVER).await()
            check(chunkSnap.exists() && chunkSnap.getString("operationId") == operationId) { "SNAPSHOT_CHUNK_MISSING_OR_CHANGED" }
            val chunk = chunkSnap.data.orEmpty()
            SafetySnapshot.checkChunkHeader(chunk, "chunk_$i", i, chunkCount)
            for (row in SafetySnapshot.expenses(chunk, "chunk_$i", ::snapshotExpenseFields)) {
                expenses.add(row.expense)
                if (row.legacy.isNotEmpty()) expenseLegacyFields[row.expense.id] = row.legacy
            }
        }
        SafetySnapshot.requireCount(
            SafetySnapshot.declaredCount(meta, "totalExpenses"), expenses.size, "meta.totalExpenses",
        )
        SafetySnapshot.requireCount(expected?.totalExpenses, expenses.size, "meta.totalExpenses")
        SafetySnapshot.requireCount(expected?.totalCategories, categories.size, "meta.totalCategories")

        val budgets = SafetySnapshot.budgets(meta)
        val recurringTemplates = SafetySnapshot.templates(meta)

        val receiptChunkCount = SafetySnapshot.chunkCount(meta, "receiptChunkCount", default = 0)
        SafetySnapshot.requireCount(expected?.receiptChunkCount, receiptChunkCount, "meta.receiptChunkCount")
        val recurringReceipts = if (receiptChunkCount > 0) {
            val collected = mutableListOf<OccurrenceReceipt>()
            for (i in 0 until receiptChunkCount) {
                val chunkSnap = snapshotDoc(u, "receipt_chunk_$i").get(Source.SERVER).await()
                // Fail closed like the expense chunks: rollback replaces the receipts
                // collection with this list, so a dropped chunk re-materialises occurrences.
                check(chunkSnap.exists() && chunkSnap.getString("operationId") == operationId) { "SNAPSHOT_CHUNK_MISSING_OR_CHANGED" }
                val chunk = chunkSnap.data.orEmpty()
                SafetySnapshot.checkChunkHeader(chunk, "receipt_chunk_$i", i, receiptChunkCount)
                collected += SafetySnapshot.receipts(chunk["recurringReceipts"], "receipt_chunk_$i.recurringReceipts")
            }
            collected
        } else {
            SafetySnapshot.receipts(meta["recurringReceipts"], "meta.recurringReceipts")
        }
        SafetySnapshot.requireCount(
            SafetySnapshot.declaredCount(meta, "totalReceipts"), recurringReceipts.size, "meta.totalReceipts",
        )
        SafetySnapshot.requireCount(expected?.totalReceipts, recurringReceipts.size, "meta.totalReceipts")
        SafetySnapshot.checkUniqueIds(expenses.map { it.id }, "expenses")
        SafetySnapshot.checkUniqueIds(recurringReceipts.map { it.id }, "recurringReceipts")
        SafetySnapshot.checkUniqueIds(categories.map { it.id }, "meta.categories")
        SafetySnapshot.checkUniqueIds(budgets?.map { it.categoryId }, "meta.categoryBudgets")
        SafetySnapshot.checkUniqueIds(recurringTemplates?.map { it.id }, "meta.recurringTemplates")

        return SnapshotData(
            categoryBudgets = budgets,
            recurringTemplates = recurringTemplates,
            recurringReceipts = recurringReceipts,
            operationId = operationId,
            expenses = expenses,
            expenseLegacyFields = expenseLegacyFields,
            categories = categories,
            preferences = preferences,
        )
    }

    suspend fun executeReplace(
        backup: BackupFormat.ParsedBackup,
        expectedUid: String,
        faultHooks: ReplacePlanner.ReplaceFaultHooks? = null,
        isResume: Boolean = false,
        expectedOperationId: String? = null,
    ): Result<ReplacePlanner.ReplaceResult> = runSuspendCatching {
        val u = uid() ?: throw IllegalStateException("Not signed in")
        if (u != expectedUid) {
            throw IllegalStateException("AUTH_ACCOUNT_CHANGED")
        }
        requireVerifiedEmail()

        if (!activeReplaceOperations.add(expectedUid)) {
            throw IllegalStateException("RESTORE_OPERATION_ALREADY_IN_PROGRESS")
        }

        val currentClientId = "android_${System.currentTimeMillis()}_${UUID.randomUUID().toString().take(6)}"
        var currentPhase = ReplacePlanner.RestorePhase.PREPARING
        var operationId = "replace_${System.currentTimeMillis()}_${UUID.randomUUID().toString().take(6)}"
        var fencingToken = 1L
        var snapshotMeta: ReplacePlanner.SnapshotMeta? = null
        var initialCreatedAt = System.currentTimeMillis()
        var preparingWritten = false
        var lastOpUpdatedAt = 0L
        fun nextOpUpdatedAt(): Long {
            val candidate = maxOf(System.currentTimeMillis(), lastOpUpdatedAt + 1L)
            lastOpUpdatedAt = candidate
            return candidate
        }
        fun fenceUpdate(step: String, batchIndex: Int? = null): Map<String, Any> {
            val ts = nextOpUpdatedAt()
            return buildMap {
                put("updatedAt", ts)
                put("progress.fencingToken", fencingToken)
                put("progress.leaseHolder", currentClientId)
                val leaseDuration = if (step == ReplacePlanner.CAPTURING_SNAPSHOT) CAPTURE_LEASE_DURATION_MS else 60_000L
                put("progress.leaseExpiresAt", System.currentTimeMillis() + leaseDuration)
                put("progress.lastBatchCommittedAt", ts)
                put("progress.step", step)
                if (batchIndex != null) put("progress.batchIndex", batchIndex)
            }
        }

        try {
            val fingerprint = ReplacePlanner.computeBackupFingerprint(backup)
            val claimed = acquireRecoveryLease(
                expectedUid, currentClientId, isResume, ReplacePlanner.RestorePhase.PREPARING,
                fingerprint, expectedOperationId,
                if (isResume) ReplacePlanner.computeLegacyBackupFingerprint(backup) else null,
            )
            preparingWritten = true
            fencingToken = checkNotNull(claimed.progress?.fencingToken)
            operationId = claimed.operationId
            lastOpUpdatedAt = claimed.updatedAt
            initialCreatedAt = claimed.createdAt
            snapshotMeta = claimed.snapshotMeta

            val capturedIds = mutableListOf<String>().takeIf { snapshotMeta == null && claimed.captureCheckpoint == null }
            if (snapshotMeta == null) faultHooks?.beforeIo?.invoke("read", "capture-ledger")
            val currentCategories: List<Category>
            val currentCategoryUpdatedAtById: Map<String, Long?>
            val currentPrefs: SyncedPreferences?
            if (claimed.captureCheckpoint != null) {
                val meta = readSafetySnapshotMeta(expectedUid)
                check(SafetySnapshot.operationId(meta) == operationId) { "SNAPSHOT_OPERATION_MISMATCH" }
                currentCategories = SafetySnapshot.categories(meta)
                currentPrefs = SafetySnapshot.preferences(meta)
                currentCategoryUpdatedAtById = (meta["categories"] as? List<*>).orEmpty().mapNotNull { item ->
                    val row = item as? Map<*, *> ?: return@mapNotNull null
                    val id = row["id"] as? String ?: return@mapNotNull null
                    id to (row["updatedAt"] as? Number)?.toLong()
                }.toMap()
            } else {
                val categorySnapshot = catCol(expectedUid).get(Source.SERVER).await()
                check(!categorySnapshot.metadata.hasPendingWrites()) { "SNAPSHOT_SOURCE_PENDING_WRITES" }
                val categories = categorySnapshot.documents
                currentCategories = categories.map { doc ->
                    val data = doc.data.orEmpty()
                    fun reject(): Nothing = error("SNAPSHOT_UNSUPPORTED_CATEGORY: ${doc.id}")
                    val name = data["name"] as? String ?: reject()
                    val icon = data["iconName"] as? String ?: reject()
                    val color = (data["colorInt"] as? Number)?.toDouble() ?: reject()
                    val order = (data["sortOrder"] as? Number)?.toDouble() ?: reject()
                    val type = data["transactionType"] as? String ?: reject()
                    if (name.isBlank() || name.trim() != name || name.length > 80 || icon.isBlank() ||
                        icon.length > 63 || color != color.toInt().toDouble() || order != order.toInt().toDouble() ||
                        order.toInt() !in 0..9999 || type !in setOf("expense", "income", "transfer") ||
                        data["deletionState"] == "deleting" || data["migrationState"] == "migrating" ||
                        doc.id.isBlank() || doc.id.length >= 64) reject()
                    Category(doc.id, name, icon, color.toInt(), type, order.toInt(),
                        data["migrationState"] as? String, data["pendingTransactionType"] as? String)
                }
                currentCategoryUpdatedAtById = categories.associate { it.id to storedExpenseRevision(it.get("updatedAt")) }
                val prefDoc = settingsPrefsDoc(expectedUid).get(Source.SERVER).await()
                check(!prefDoc.metadata.hasPendingWrites()) { "SNAPSHOT_SOURCE_PENDING_WRITES" }
                currentPrefs = if (prefDoc.exists()) {
                    val data = prefDoc.data.orEmpty()
                    val supported = setOf("currency", "locale", "themeMode", "onboardingComplete", "dailyReminder",
                        "reminderHour", "reminderMinute", "analyticsPeriod", "monthlyBudget", "updatedAt")
                    val prefs = runCatching { SafetySnapshot.preferences(mapOf("preferences" to data)) }.getOrNull()
                    val budget = prefs?.monthlyBudget
                    check(data.keys.all { it in supported } && prefs != null &&
                        (budget == null || (budget * 100).roundToLong() / 100.0 == budget)) {
                        "SNAPSHOT_UNSUPPORTED_METADATA: preferences"
                    }
                    prefs
                } else null

            }
            val basePlan = ReplacePlanner.planReplace(emptyList(), currentCategories, currentPrefs, backup)
            check(basePlan.conflicts.isEmpty()) { "REPLACE_PLAN_CONFLICTS: ${basePlan.conflicts.joinToString("; ")}" }
            if (snapshotMeta == null) {
                faultHooks?.beforeIo?.invoke("write", "capture-snapshot")
                snapshotMeta = captureSafetySnapshot(claimed, currentCategories, currentCategoryUpdatedAtById, currentPrefs,
                    { fenceUpdate(ReplacePlanner.CAPTURING_SNAPSHOT) }, faultHooks, capturedIds)
            } else if (claimed.expenseCheckpoint == null) {
                assertSnapshotSourceCounts(expectedUid, snapshotMeta.totalExpenses, snapshotMeta.totalReceipts)
            }
            val targetIds = backup.expenses.mapTo(hashSetOf()) { it.id }
            val staleIds = capturedIds.orEmpty().filter { it !in targetIds }
            val plan = basePlan.copy(expenseIdsToDelete = staleIds, counts = basePlan.counts.copy(expensesToDeleteCount = staleIds.size))
            val initialOp = claimed.copy(plannedCounts = plan.counts, captureCheckpoint = null)

            if (faultHooks?.failAfterSnapshot == true) {
                throw IllegalStateException("FAULT_INJECTED_AFTER_SNAPSHOT")
            }

            currentPhase = ReplacePlanner.RestorePhase.SNAPSHOT_READY
            setRestoreOperation(
                expectedUid,
                initialOp.copy(
                    phase = ReplacePlanner.RestorePhase.SNAPSHOT_READY,
                    updatedAt = nextOpUpdatedAt(),
                    snapshotMeta = snapshotMeta,
                    progress = ReplacePlanner.RestoreJournalProgress(
                        leaseHolder = currentClientId,
                        leaseExpiresAt = System.currentTimeMillis() + 60_000L,
                        fencingToken = fencingToken,
                    ),
                ),
            )

            currentPhase = ReplacePlanner.RestorePhase.APPLYING
            setRestoreOperation(
                expectedUid,
                initialOp.copy(
                    phase = ReplacePlanner.RestorePhase.APPLYING,
                    updatedAt = nextOpUpdatedAt(),
                    snapshotMeta = snapshotMeta,
                    progress = ReplacePlanner.RestoreJournalProgress(
                        step = "categories",
                        batchIndex = 0,
                        leaseHolder = currentClientId,
                        leaseExpiresAt = System.currentTimeMillis() + 60_000L,
                        fencingToken = fencingToken,
                    ),
                ),
            )

            // 1. Categories, chunked by the rules' per-batch document-access budget (AUD-001).
            // The lease renewal in the same batch costs no document access.
            verifyAndRenewRecoveryLease(expectedUid, currentClientId, fencingToken)
            val categoryChunks = RestoreBatches.chunkByBudgetCheck(plan.categoriesToUpsert, 400) {
                it.transactionType != "expense"
            }
            var categoryBatchIndex = 0
            for (chunk in categoryChunks) {
                val batch = firestore.batch()
                for (c in chunk) {
                    val ref = catDoc(expectedUid, c.id)
                    val existingUpdatedAt = currentCategoryUpdatedAtById[c.id]
                    val payload = buildMap<String, Any> {
                        put("name", c.name.trim().take(80))
                        put("iconName", c.iconName.take(63))
                        put("colorInt", c.colorInt.toLong())
                        put("transactionType", c.transactionType)
                        put("sortOrder", c.sortOrder)
                        put("updatedAt", BackupFormat.restoredCategoryRevision(c.updatedAt, existingRevision = existingUpdatedAt))
                        put("id", c.id)
                    }
                    batch.set(ref, payload, SetOptions.merge())
                }
                batch.update(restoreOpDoc(expectedUid), fenceUpdate("categories", categoryBatchIndex))
                batch.commit().await()
                categoryBatchIndex++
                if (faultHooks?.failAfterCategoryBatch == categoryBatchIndex) {
                    throw IllegalStateException("FAULT_INJECTED_AFTER_CATEGORY_BATCH")
                }
            }

            verifyAndRenewRecoveryLease(expectedUid, currentClientId, fencingToken)
            val expenseTargets = plan.expensesToUpsert.map { e ->
                RestoredExpenseWrite(e.id, mapOf(
                    "amount" to ((e.amount * 100.0).roundToLong() / 100.0),
                    "dateMillis" to e.dateMillis,
                    "categoryId" to e.categoryId,
                    "note" to e.note.take(2000),
                    "transactionType" to e.transactionType,
                    "id" to e.id,
                ))
            }
            val expenseCheckpoint = reconcileRestoreExpenses(
                expectedUid, "replace",
                expenseTargets,
                claimed.expenseCheckpoint, ::fenceUpdate, faultHooks, capturedIds,
            )

            // 4. Preferences update
            verifyAndRenewRecoveryLease(expectedUid, currentClientId, fencingToken)
            if (backup.schemaVersion >= 2) {
                applyBudgetCollection(expectedUid, backup.categoryBudgets, true) { fenceUpdate("budgets") }
            }
            if (backup.schemaVersion == 3 && backup.recurring != null) {
                // A receipt newer than the backup would make catch-up skip a charge this
                // Replace has just removed (FIN-001).
                applyRecurringCollection(
                    expectedUid, backup.recurring, true,
                    fenceUpdate = { fenceUpdate("recurring") }, deleteExtraReceipts = true,
                )
            }
            if (faultHooks?.failBeforePreferences == true) {
                throw IllegalStateException("FAULT_INJECTED_BEFORE_PREFERENCES")
            }
            // 5. Verification
            currentPhase = ReplacePlanner.RestorePhase.VERIFYING
            setRestoreOperation(
                expectedUid,
                initialOp.copy(
                    phase = ReplacePlanner.RestorePhase.VERIFYING,
                    expenseCheckpoint = expenseCheckpoint,
                    updatedAt = nextOpUpdatedAt(),
                    snapshotMeta = snapshotMeta,
                    progress = ReplacePlanner.RestoreJournalProgress(
                        leaseHolder = currentClientId,
                        leaseExpiresAt = System.currentTimeMillis() + 60_000L,
                        fencingToken = fencingToken,
                    ),
                ),
            )

            if (faultHooks?.failDuringVerification == true) {
                throw IllegalStateException("FAULT_INJECTED_DURING_VERIFICATION")
            }
            faultHooks?.beforeIo?.invoke("read", "verify-replace")

            for (c in plan.categoriesToUpsert) {
                val catDocSnap = catDoc(expectedUid, c.id).get(Source.SERVER).await()
                if (!catDocSnap.exists() || catDocSnap.getString("name") != c.name.trim().take(80) ||
                    catDocSnap.getString("iconName") != c.iconName.take(63) ||
                    catDocSnap.getLong("colorInt") != c.colorInt.toLong() ||
                    catDocSnap.getString("transactionType") != c.transactionType ||
                    catDocSnap.getLong("sortOrder") != c.sortOrder.toLong()) {
                    error("REPLACE_VERIFICATION_FAILED: category ${c.id} payload differs")
                }
            }

            // Count all documents, then verify bounded canonical payloads across the ID range.
            // The journal checkpoint is atomic with every expense mutation.
            val count = expCol(expectedUid).count().get(com.google.firebase.firestore.AggregateSource.SERVER).await().count
            check(count == expenseTargets.size.toLong()) {
                "REPLACE_VERIFICATION_FAILED: expense count $count, expected ${expenseTargets.size}"
            }
            val ordered = expenseTargets.sortedBy { it.id }
            val sampleSize = minOf(10, ordered.size)
            val sample = if (sampleSize <= 1) ordered else (0 until sampleSize).map {
                ordered[(it.toLong() * (ordered.size - 1) / (sampleSize - 1)).toInt()]
            }
            val sampledDocs = readStoredExpenseDocs(expectedUid, sample.map { it.id })
            for (expected in sample) {
                check(matchesRestoredExpense(sampledDocs[expected.id]?.data, expected.payload, overwrite = false)) {
                    "REPLACE_VERIFICATION_FAILED: expense ${expected.id} payload differs"
                }
            }

            // Commit preferences only with the terminal journal transition.
            verifyAndRenewRecoveryLease(expectedUid, currentClientId, fencingToken)
            val committedPreferences = finishRestore(
                expectedUid,
                initialOp.copy(
                    phase = ReplacePlanner.RestorePhase.COMPLETED,
                    updatedAt = System.currentTimeMillis(),
                    snapshotMeta = snapshotMeta,
                    // Terminal writes keep the lease progress: the rules fence terminal
                    // transitions while a lease is active, and a stripped progress map
                    // would both fail the fence and reopen the zombie-completion hole.
                    progress = ReplacePlanner.RestoreJournalProgress(
                        leaseHolder = currentClientId,
                        leaseExpiresAt = System.currentTimeMillis() + 60_000L,
                        fencingToken = fencingToken,
                    ),
                ),
                plan.preferencesToUpdate,
            )
            currentPhase = ReplacePlanner.RestorePhase.COMPLETED
            committedPreferences?.let { preferenceManager.applySyncedPreferences(it) }

            ReplacePlanner.ReplaceResult(
                success = true,
                operationId = operationId,
                plan = plan,
                phase = ReplacePlanner.RestorePhase.COMPLETED,
            )
        } catch (e: Throwable) {
            val errorMsg = e.message ?: e.toString()
            // Once a snapshot exists (created this run, or carried over by a resume) a
            // failure still in PREPARING must be journaled too, or the operation sits in
            // PREPARING behind this dead holder's lease and the next resume is refused.
            if (currentPhase != ReplacePlanner.RestorePhase.COMPLETED &&
                (preparingWritten || currentPhase != ReplacePlanner.RestorePhase.PREPARING || snapshotMeta != null)
            ) {
                // Size preflight runs before any snapshot or ledger write.
                val preflightRejected = currentPhase == ReplacePlanner.RestorePhase.PREPARING &&
                    snapshotMeta == null && (errorMsg == "SNAPSHOT_TOO_LARGE" ||
                        errorMsg.startsWith("REPLACE_PLAN_CONFLICTS:") || errorMsg.startsWith("SNAPSHOT_UNSUPPORTED_") ||
                        errorMsg.startsWith("SNAPSHOT_SOURCE_COUNT_MISMATCH:"))
                try {
                    faultHooks?.beforeIo?.invoke("write", "record-replace-failure")
                    recordRestoreFailure(
                        expectedUid,
                        ReplacePlanner.RestoreOperationDoc(
                            operationId = operationId,
                            ownerUid = expectedUid,
                            mode = "replace",
                            backupFingerprint = ReplacePlanner.computeBackupFingerprint(backup),
                            phase = if (preflightRejected) ReplacePlanner.RestorePhase.ROLLED_BACK
                                else ReplacePlanner.RestorePhase.FAILED_RECOVERABLE,
                            createdAt = initialCreatedAt,
                            updatedAt = nextOpUpdatedAt(),
                            snapshotMeta = snapshotMeta,
                            error = if ((e as? FirebaseFirestoreException)?.code == FirebaseFirestoreException.Code.RESOURCE_EXHAUSTED)
                                ReplacePlanner.RECOVERY_QUOTA_ERROR else errorMsg.take(500),
                            failedFromPhase = currentPhase,
                            initiatorPlatform = "android",
                            // Release the lease (as web does): every call mints a new
                            // holder id, so a live expiry here made the user's own
                            // immediate resume or rollback fail as a concurrent client.
                            progress = ReplacePlanner.RestoreJournalProgress(
                                step = ReplacePlanner.CAPTURING_SNAPSHOT.takeIf { currentPhase == ReplacePlanner.RestorePhase.PREPARING },
                                leaseHolder = currentClientId,
                                leaseExpiresAt = if (preflightRejected) System.currentTimeMillis() + 60_000L else 0L,
                                fencingToken = fencingToken,
                            ),
                        ),
                    )
                } catch (_: Exception) {}
            }
            throw e
        } finally {
            activeReplaceOperations.remove(expectedUid)
        }
    }

    suspend fun resumeReplace(
        operation: ReplacePlanner.RestoreOperationDoc,
        backup: BackupFormat.ParsedBackup,
        expectedUid: String,
        faultHooks: ReplacePlanner.ReplaceFaultHooks? = null,
    ): Result<ReplacePlanner.ReplaceResult> {
        if (operation.ownerUid != expectedUid) {
            return Result.failure(IllegalStateException("AUTH_ACCOUNT_CHANGED"))
        }
        val currentFp = ReplacePlanner.computeBackupFingerprint(backup)
        val legacyFp = ReplacePlanner.computeLegacyBackupFingerprint(backup)
        if (currentFp != operation.backupFingerprint && legacyFp != operation.backupFingerprint) {
            return Result.failure(IllegalStateException("FINGERPRINT_MISMATCH: Selected backup does not match the unfinished operation"))
        }
        return executeReplace(backup, expectedUid, faultHooks, isResume = true, expectedOperationId = operation.operationId)
    }

    suspend fun rollbackReplace(
        operation: ReplacePlanner.RestoreOperationDoc,
        expectedUid: String,
        faultHooks: ReplacePlanner.ReplaceFaultHooks? = null,
    ): Result<Unit> = runSuspendCatching {
        val u = uid() ?: throw IllegalStateException("Not signed in")
        if (u != expectedUid || operation.ownerUid != expectedUid) {
            throw IllegalStateException("AUTH_ACCOUNT_CHANGED")
        }
        requireVerifiedEmail()

        val currentClientId = "android_${System.currentTimeMillis()}_${UUID.randomUUID().toString().take(6)}"
        if (!activeReplaceOperations.add(expectedUid)) {
            throw IllegalStateException("RESTORE_OPERATION_ALREADY_IN_PROGRESS")
        }
        var claimed: ReplacePlanner.RestoreOperationDoc? = null
        var rollbackCommitted = false
        var lastOpUpdatedAt = operation.updatedAt
        fun nextOpUpdatedAt(): Long {
            val candidate = maxOf(System.currentTimeMillis(), lastOpUpdatedAt + 1L)
            lastOpUpdatedAt = candidate
            return candidate
        }

        try {
            if (ReplacePlanner.canCancelSnapshotCapture(operation)) {
                cancelSnapshotCapture(expectedUid, operation.operationId)
                return@runSuspendCatching
            }
            check(operation.initiatorPlatform == "android") { "RESTORE_ORIGIN_PLATFORM_REQUIRED" }
            var checkedSnapshot: SnapshotData? = null
            val rollback = acquireRecoveryLease(
                expectedUid, currentClientId, true, ReplacePlanner.RestorePhase.ROLLING_BACK,
                operation.backupFingerprint, operation.operationId,
            ) { previous ->
                val checkpoint = previous.expenseCheckpoint
                if (checkpoint?.direction == "rollback" && checkpoint.stage == "done") return@acquireRecoveryLease
                faultHooks?.beforeIo?.invoke("read", "rollback-snapshot")
                val snapshot = readSafetySnapshot(expectedUid, previous.snapshotMeta)
                check(snapshot.operationId == previous.operationId) { "SNAPSHOT_OPERATION_MISMATCH" }
                OccurrenceReceipt.requireIdentities(snapshot.recurringReceipts.orEmpty())
                val phase = if (previous.phase == ReplacePlanner.RestorePhase.FAILED_RECOVERABLE)
                    previous.failedFromPhase else previous.phase
                val legacyMutation = phase == ReplacePlanner.RestorePhase.ROLLING_BACK ||
                    phase == ReplacePlanner.RestorePhase.VERIFYING ||
                    previous.progress?.step in setOf("expenses_delete", "expenses_upsert", "preferences")
                if (previous.snapshotMeta != null && phase != ReplacePlanner.RestorePhase.ROLLING_BACK) {
                    val checkReceipts = (checkpoint == null && !legacyMutation) ||
                        (checkpoint?.direction == "replace" && checkpoint.stage != "done")
                    assertSnapshotSourceCounts(
                        expectedUid,
                        snapshot.expenses.size.takeIf { checkpoint == null && !legacyMutation },
                        snapshot.recurringReceipts?.size.takeIf { checkReceipts && snapshot.recurringTemplates != null },
                    )
                }
                checkedSnapshot = snapshot
            }
            val snapshot = checkedSnapshot
            claimed = rollback
            lastOpUpdatedAt = rollback.updatedAt
            val fencingToken = checkNotNull(rollback.progress?.fencingToken)
            fun fenceUpdate(step: String): Map<String, Any> {
                val ts = nextOpUpdatedAt()
                return mapOf(
                    "updatedAt" to ts,
                    "progress.fencingToken" to fencingToken,
                    "progress.leaseHolder" to currentClientId,
                    "progress.leaseExpiresAt" to (System.currentTimeMillis() + 60_000L),
                    "progress.lastBatchCommittedAt" to ts,
                    "progress.step" to step,
                )
            }
            if (faultHooks?.failDuringRollback == true) {
                throw IllegalStateException("FAULT_INJECTED_DURING_ROLLBACK")
            }

            val expensesDone = rollback.expenseCheckpoint?.let { it.direction == "rollback" && it.stage == "done" } == true
            check(expensesDone || snapshot != null) { "RESTORE_CHECKPOINT_CHANGED" }
            if (!expensesDone && snapshot != null) {
                // 1. Categories — budgeted exactly like the apply step: a rollback that cannot
                // commit its category batch leaves the account half-replaced (AUD-001).
                verifyAndRenewRecoveryLease(expectedUid, currentClientId, fencingToken)
                for (chunk in RestoreBatches.chunkByBudgetCheck(snapshot.categories, 400) {
                    it.transactionType != "expense"
                }) {
                    val batch = firestore.batch()
                    for (c in chunk) {
                        val ref = catDoc(expectedUid, c.id)
                        val payload = buildMap<String, Any> {
                            put("name", c.name.trim().take(80))
                            put("iconName", c.iconName.take(63))
                            put("colorInt", c.colorInt.toLong())
                            put("transactionType", c.transactionType)
                            put("sortOrder", c.sortOrder)
                            put("updatedAt", System.currentTimeMillis())
                            put("id", c.id)
                        }
                        // Merge so legacy fields a failed replace never touched (deletionState,
                        // recurringTemplateCount, migration markers) survive the round trip.
                        batch.set(ref, payload, SetOptions.merge())
                    }
                    batch.update(restoreOpDoc(expectedUid), fenceUpdate("rollback_categories"))
                    batch.commit().await()
                }

                // 1a. Restore recurring collections BEFORE deleting extra categories: a
                // failed replace may have created categories with recurring templates
                // attached, and the rules refuse to stage or delete a category whose
                // recurringTemplateCount is non-zero. replace=true first deletes the
                // extra templates (decrementing those counters), which unblocks 1b.
                // Snapshot templates reference snapshot categories, restored in step 1.
                if (snapshot.recurringTemplates != null) {
                    applyRecurringCollection(
                        expectedUid,
                        RecurringBackupSection(
                            templates = snapshot.recurringTemplates,
                            receipts = snapshot.recurringReceipts ?: emptyList(),
                        ),
                        replace = true,
                        fenceUpdate = { fenceUpdate("rollback_recurring") },
                        deleteExtraReceipts = true,
                    )
                }

                // 1b. Delete extra categories introduced by failed replacement
                verifyAndRenewRecoveryLease(expectedUid, currentClientId, fencingToken)
                val currentCatSnap = catCol(expectedUid).get(Source.SERVER).await()
                val snapshotCategoryIds = snapshot.categories.map { it.id }.toSet()
                val extraCategories = currentCatSnap.documents.filter { it.id !in snapshotCategoryIds }
                for (extraCat in extraCategories) {
                    // Stage deletionState atomically with the restore fence so the write passes
                    // allowWriteDuringRestore() under the active ROLLING_BACK lease (AUS-A01).
                    val stageBatch = firestore.batch()
                    stageBatch.set(
                        extraCat.reference,
                        mapOf("deletionState" to "deleting", "updatedAt" to System.currentTimeMillis()),
                        SetOptions.merge(),
                    )
                    stageBatch.update(restoreOpDoc(expectedUid), fenceUpdate("rollback_stage_category_deletions"))
                    stageBatch.commit().await()
                    val batch = firestore.batch()
                    batch.delete(budgetCol(expectedUid).document(extraCat.id))
                    batch.delete(extraCat.reference)
                    batch.update(restoreOpDoc(expectedUid), fenceUpdate("rollback_extra_categories"))
                    batch.commit().await()
                }

                // A full overwrite removes fields added by Replace, including a stale idempotency key.
                verifyAndRenewRecoveryLease(expectedUid, currentClientId, fencingToken)
                reconcileRestoreExpenses(
                    expectedUid, "rollback",
                    snapshot.expenses.map { e ->
                        RestoredExpenseWrite(e.id, mapOf(
                            "amount" to ((e.amount * 100.0).roundToLong() / 100.0),
                            "dateMillis" to e.dateMillis,
                            "categoryId" to e.categoryId,
                            "note" to e.note.take(2000),
                            "transactionType" to e.transactionType,
                            "deleted" to e.deleted,
                            "id" to e.id,
                        ) + snapshot.expenseLegacyFields[e.id].orEmpty())
                    },
                    rollback.expenseCheckpoint?.takeIf { it.direction == "rollback" },
                    { step, _ -> fenceUpdate(step) }, faultHooks,
                )

            }

            val preferences: SyncedPreferences?
            val budgets: List<com.aus.ausgegeben.data.entity.CategoryBudget>?
            if (snapshot == null) {
                faultHooks?.beforeIo?.invoke("read", "rollback-snapshot-metadata")
                val meta = readSafetySnapshotMeta(expectedUid)
                check(SafetySnapshot.operationId(meta) == rollback.operationId) { "SNAPSHOT_OPERATION_MISMATCH" }
                preferences = SafetySnapshot.preferences(meta)
                budgets = SafetySnapshot.budgets(meta)
                SafetySnapshot.checkUniqueIds(budgets?.map { it.categoryId }, "meta.categoryBudgets")
            } else {
                preferences = snapshot.preferences
                budgets = snapshot.categoryBudgets
            }
            budgets?.let {
                applyBudgetCollection(expectedUid, it, true) { fenceUpdate("rollback_budgets") }
            }

            // Restore preferences and advance the journal atomically.
            verifyAndRenewRecoveryLease(expectedUid, currentClientId, fencingToken)
            faultHooks?.beforeIo?.invoke("write", "complete-rollback")
            val restoredPreferences = finishRestore(
                expectedUid,
                rollback.copy(
                    phase = ReplacePlanner.RestorePhase.ROLLED_BACK,
                    updatedAt = nextOpUpdatedAt(),
                    // Keep the lease progress on the terminal write: the rules fence
                    // terminal transitions while a lease is active (see executeReplace).
                    progress = ReplacePlanner.RestoreJournalProgress(
                        leaseHolder = currentClientId,
                        leaseExpiresAt = System.currentTimeMillis() + 60_000L,
                        fencingToken = fencingToken,
                    ),
                ),
                preferences,
            )
            rollbackCommitted = true
            restoredPreferences?.let { preferenceManager.applySyncedPreferences(it) }

            // Keep the terminal journal available for cleanup if Firestore rejects it now.
            try {
                deleteSafetySnapshot(expectedUid)
            } catch (_: FirebaseFirestoreException) {}
        } catch (e: Throwable) {
            val failed = claimed ?: throw e
            if (rollbackCommitted) throw e
            val errorMsg = e.message ?: e.toString()
            try {
                recordRestoreFailure(
                    expectedUid,
                    failed.copy(
                        phase = ReplacePlanner.RestorePhase.FAILED_RECOVERABLE,
                        updatedAt = nextOpUpdatedAt(),
                        error = if ((e as? FirebaseFirestoreException)?.code == FirebaseFirestoreException.Code.RESOURCE_EXHAUSTED)
                            ReplacePlanner.RECOVERY_QUOTA_ERROR else "Rollback failed: $errorMsg".take(500),
                        failedFromPhase = ReplacePlanner.RestorePhase.ROLLING_BACK,
                        progress = failed.progress?.copy(leaseExpiresAt = 0L),
                    ),
                )
            } catch (_: Exception) {}
            throw e
        } finally {
            activeReplaceOperations.remove(expectedUid)
        }
    }

    suspend fun dismissCompletedOperation(expectedUid: String): Result<Unit> = runSuspendCatching {
        val u = uid() ?: throw IllegalStateException("Not signed in")
        if (u != expectedUid) {
            throw IllegalStateException("AUTH_ACCOUNT_CHANGED")
        }
        requireVerifiedEmail()
        deleteSafetySnapshot(expectedUid)
        restoreOpDoc(expectedUid).update("dismissed", true).await()
    }
}
