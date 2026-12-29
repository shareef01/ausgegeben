package com.aus.ausgegeben.data

import com.aus.ausgegeben.data.auth.AuthRepository
import com.aus.ausgegeben.data.entity.RecurringTemplate
import com.aus.ausgegeben.data.entity.Recurrence
import com.aus.ausgegeben.util.expenseDocumentId
import com.aus.ausgegeben.util.OccurrenceReceipt
import com.google.firebase.firestore.FieldPath
import com.google.firebase.firestore.MetadataChanges
import com.google.firebase.firestore.Source
import com.google.firebase.firestore.Transaction
import com.google.firebase.firestore.WriteBatch
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.tasks.await
import javax.inject.Inject
import javax.inject.Singleton

/** A recurring occurrence that cannot be reconciled without the owner's decision (web parity). */
data class RecurringIssue(
    val code: String,
    val templateId: String,
    val scheduledDate: String,
    val receiptId: String,
    val receiptExpenseId: String,
    val expectedExpenseId: String,
)

/**
 * Fail-closed signal for one template that cannot be reconciled without its owner (web
 * RecurringIssueError). [reconcile] quarantines that template and keeps servicing the rest;
 * the message is the issue code, so callers matching the old require/check messages still
 * work. Codes: RECURRING_RECEIPT_INVALID, RECURRING_IDENTITY_CONFLICT (no receipt, and the
 * occurrence's expense id holds a row with another key), INVALID_RECURRING_TEMPLATE,
 * RECURRING_CATEGORY_UNAVAILABLE (missing, being deleted or changed, or of another type; the
 * occurrence can't be skipped then, because the rules check the category too).
 */
open class RecurringIssueException(val issue: RecurringIssue) : Exception(issue.code)

/** The occurrence's immutable receipt does not prove its identity. */
class RecurringReceiptInvalidException(
    templateId: String,
    scheduledDate: String,
    receiptExpenseId: String?,
    expectedExpenseId: String,
) : RecurringIssueException(
    RecurringIssue(
        code = "RECURRING_RECEIPT_INVALID",
        templateId = templateId,
        scheduledDate = scheduledDate,
        receiptId = Recurrence.receiptId(templateId, scheduledDate),
        receiptExpenseId = receiptExpenseId ?: "",
        expectedExpenseId = expectedExpenseId,
    ),
)

private val lastIssuesByOwner = java.util.concurrent.ConcurrentHashMap<String, List<RecurringIssue>>()
/** Whether the most recent pass, per owner, stopped at its budget with due work left (AUS-202). */
private val lastPassIncompleteByOwner = java.util.concurrent.ConcurrentHashMap<String, Boolean>()

@Singleton
class RecurringRepository @Inject constructor(private val client: FirestoreClient, private val auth: AuthRepository) {
    private val db get() = client.get()
    val uid get() = auth.currentUserId
    private fun owned(u: String) { check(uid == u) { "AUTH_ACCOUNT_CHANGED" }; check(auth.currentUser?.isEmailVerified == true) { "EMAIL_NOT_VERIFIED" } }
    private fun templates(u: String) = db.collection("users").document(u).collection(FirestorePaths.RECURRING_COLLECTION)
    private fun category(u: String, id: String) = db.collection("users").document(u).collection("categories").document(id)
    private fun usable(d: Map<String,Any>?, type: String) = d != null && d["transactionType"] == type && d["deletionState"] != "deleting" && d["migrationState"] != "migrating"
    private fun eligible(d: Map<String,Any>?, type: String) { check(usable(d,type)) { "RECURRING_CATEGORY_UNAVAILABLE" } }
    data class Snapshot(val owner: String?, val rows: List<RecurringTemplate> = emptyList(), val incomplete: Boolean = true, val error: Boolean = false)
    fun observe(u: String) = callbackFlow {
        val alive=java.util.concurrent.atomic.AtomicBoolean(true)
        val subscription=templates(u).addSnapshotListener(MetadataChanges.INCLUDE) { snap, error ->
            if (alive.get() && uid == u) {
                val rows=runCatching { snap?.documents?.map { RecurringTemplate.from(it.id,it.data!!) } ?: emptyList() }
                trySend(Snapshot(u, rows.getOrDefault(emptyList()), snap?.metadata?.isFromCache ?: true, error != null || rows.isFailure))
            }
        }
        awaitClose { alive.set(false); subscription.remove() }
    }
    suspend fun getAll(u: String, forBackup: Boolean = false): List<RecurringTemplate> {
        owned(u)
        val snap = templates(u).get(Source.SERVER).await()
        owned(u)
        check(!forBackup || !snap.metadata.hasPendingWrites()) { "RECURRING_EXPORT_PENDING_WRITES" }
        return snap.documents.mapNotNull { doc ->
            val template = runCatching { RecurringTemplate.from(doc.id, doc.data.orEmpty()) }.getOrNull()
            check(!forBackup || template != null) { "RECURRING_EXPORT_UNSUPPORTED: ${doc.id}" }
            template
        }
    }
    suspend fun save(u: String, template: RecurringTemplate, expectedAt: Long?, now: Long = System.currentTimeMillis()) {
        owned(u); require(template.valid()) { "INVALID_RECURRING_TEMPLATE" }
        val target=templates(u).document(template.id); target.get(Source.SERVER).await()
        db.runTransaction { tx ->
            owned(u); val old=tx.get(target); val previous=if(old.exists()) RecurringTemplate.from(old.id,old.data!!) else null
            check(previous?.updatedAt == expectedAt) { "RECURRING_CONFLICT" }
            check(previous == null || previous.timeZone == template.timeZone) { "RECURRING_TIMEZONE_IMMUTABLE" }
            val newCategory=category(u,template.categoryId); val newCat=tx.get(newCategory); eligible(newCat.data,template.transactionType)
            val oldCategory=previous?.takeIf { it.categoryId != template.categoryId }?.let { category(u,it.categoryId) }
            val oldCat=oldCategory?.let { tx.get(it) }
            var next=template
            if(previous != null) {
                val pauseOnly=previous.enabled && !template.enabled && previous.copy(enabled=false,updatedAt=template.updatedAt) == template
                val index=if(pauseOnly) previous.nextIndex else Recurrence.indexAfter(template,Recurrence.localDate(now,template.timeZone))
                next=template.copy(nextIndex=index,nextDate=Recurrence.date(template,index),createdAt=previous.createdAt)
            }
            owned(u)
            if(previous == null || previous.categoryId != template.categoryId) tx.update(newCategory,mapOf("recurringTemplateCount" to ((newCat.getLong("recurringTemplateCount") ?: 0)+1),"recurringMutationId" to template.id))
            if(oldCategory != null) tx.update(oldCategory,mapOf("recurringTemplateCount" to maxOf(0,(oldCat!!.getLong("recurringTemplateCount") ?: 0)-1),"recurringMutationId" to template.id))
            tx.set(target,next.copy(updatedAt=maxOf(now,(previous?.updatedAt ?: 0)+1)).payload()); Unit
        }.await()
    }
    suspend fun remove(u: String, id: String, expectedAt: Long) {
        owned(u); val target=templates(u).document(id); target.get(Source.SERVER).await()
        db.runTransaction { tx ->
            owned(u); val old=tx.get(target); check(old.exists() && old.getLong("updatedAt") == expectedAt) { "RECURRING_CONFLICT" }
            val cat=category(u,old.getString("categoryId")!!); val snapshot=tx.get(cat); owned(u)
            tx.update(cat,mapOf("recurringTemplateCount" to maxOf(0,(snapshot.getLong("recurringTemplateCount") ?: 0)-1),"recurringMutationId" to id)); tx.delete(target); Unit
        }.await()
    }
    suspend fun materialize(u: String, id: String, now: Long = System.currentTimeMillis()): RecurringTemplate? {
        owned(u); val target=templates(u).document(id); target.get(Source.SERVER).await()
        var attemptedDate: String?=null; var attemptedRevision=0L
        try { return db.runTransaction { tx ->
            owned(u); val snap=tx.get(target); if(!snap.exists()) return@runTransaction null
            val template=RecurringTemplate.from(id,snap.data!!)
            if(!template.valid()) throw RecurringIssueException(RecurringIssue("INVALID_RECURRING_TEMPLATE", id, template.nextDate ?: "", "", "", ""))
            val date=template.nextDate
            if(!template.enabled || date == null || date > Recurrence.localDate(now,template.timeZone)) return@runTransaction null
            attemptedDate=date; attemptedRevision=template.updatedAt
            val key=Recurrence.key(id,date); val expenseId=expenseDocumentId(key)
            val receipt=db.collection("users").document(u).collection(FirestorePaths.OCCURRENCES_COLLECTION).document(Recurrence.receiptId(id,date))
            val expense=db.collection("users").document(u).collection("expenses").document(expenseId)
            val receiptSnap=tx.get(receipt); val existing=tx.get(expense); val cat=tx.get(category(u,template.categoryId)); owned(u)
            if(!usable(cat.data,template.transactionType))
                throw RecurringIssueException(RecurringIssue("RECURRING_CATEGORY_UNAVAILABLE", id, date, Recurrence.receiptId(id,date), "", expenseId))
            // Web parity (AUD-001/AUD-008): a receipt is authority only when it proves this
            // occurrence's deterministic expense id. Invalid metadata is quarantined, never
            // skipped silently and never acted upon; a proven receipt overrides a lost key.
            val state = Recurrence.receiptState(receiptSnap.exists(), receiptSnap.getString("templateId"), receiptSnap.getString("scheduledDate"), receiptSnap.getString("expenseId"), id, date, expenseId)
            if (state == "invalid") throw RecurringReceiptInvalidException(id, date, receiptSnap.getString("expenseId"), expenseId)
            if(state == "absent" && existing.exists() && existing.getString("idempotencyKey")!=key)
                throw RecurringIssueException(RecurringIssue("RECURRING_IDENTITY_CONFLICT", id, date, Recurrence.receiptId(id,date), "", expenseId))
            if(!receiptSnap.exists()) {
                if (!existing.exists()) {
                    val recovery = tx.get(restoreOpDoc(u))
                    tx.set(expense, mapOf(
                        "amount" to template.amount, "categoryId" to template.categoryId,
                        "note" to template.note.trim().take(2000), "transactionType" to template.transactionType,
                        "dateMillis" to Recurrence.entryMillis(date, template.timeZone), "updatedAt" to now,
                        "idempotencyKey" to key,
                        "writeFence" to expenseWriteFence(expenseRecoveryGeneration(recovery)),
                    ))
                }
                tx.set(receipt,mapOf("templateId" to id,"scheduledDate" to date,"expenseId" to expenseId,"createdAt" to now))
            }
            val index=template.nextIndex+1; val next=template.copy(nextIndex=index,nextDate=Recurrence.date(template,index),updatedAt=maxOf(now,template.updatedAt+1))
            tx.update(target,mapOf("nextIndex" to next.nextIndex,"nextDate" to next.nextDate,"updatedAt" to next.updatedAt)); next
        }.await() } catch(error: com.google.firebase.firestore.FirebaseFirestoreException) {
            val date=attemptedDate
            if(date!=null && error.code==com.google.firebase.firestore.FirebaseFirestoreException.Code.PERMISSION_DENIED) {
                owned(u)
                val fresh=target.get(Source.SERVER).await()
                val receipt=db.collection("users").document(u).collection(FirestorePaths.OCCURRENCES_COLLECTION).document(Recurrence.receiptId(id,date)).get(Source.SERVER).await()
                owned(u)
                val next=if(fresh.exists()) RecurringTemplate.from(id,fresh.data!!) else null
                if(Recurrence.materializeFallbackAcceptance(next, attemptedRevision, date, receipt.exists(), receipt.getString("templateId"), receipt.getString("scheduledDate"), receipt.getString("expenseId"), id, expenseDocumentId(Recurrence.key(id,date)))) return next
            }
            throw error
        }
    }
    fun clearIssuesForOwner(u: String) {
        lastIssuesByOwner.remove(u)
        lastPassIncompleteByOwner.remove(u)
    }

    suspend fun reconcile(u: String, now: Long = System.currentTimeMillis()): Int {
        owned(u)
        val snap = templates(u).get(Source.SERVER).await()
        owned(u)
        val rows = mutableListOf<RecurringTemplate>()
        val issues = mutableListOf<RecurringIssue>()
        val quarantined = mutableSetOf<String>()
        for (doc in snap.documents) {
            val parsed = runCatching { RecurringTemplate.from(doc.id, doc.data!!) }.getOrNull()
            if (parsed == null) {
                issues += RecurringIssue("INVALID_RECURRING_TEMPLATE", doc.id, "", "", "", "")
                quarantined += doc.id
            } else {
                rows += parsed
            }
        }
        var count = 0
        repeat(Recurrence.MAX_PER_PASS) {
            val due = rows.filter { it.enabled && it.nextDate != null && it.nextDate <= Recurrence.localDate(now, it.timeZone) && it.id !in quarantined }
                .minWithOrNull(compareBy<RecurringTemplate> { it.nextDate }.thenBy { it.id })
            if (due == null) { lastIssuesByOwner[u] = issues.toList(); lastPassIncompleteByOwner[u] = false; return count }
            val next = try {
                materialize(u, due.id, now)
            } catch (e: RecurringIssueException) {
                // One unreconcilable template must not stall every other template.
                issues += e.issue; quarantined += due.id; return@repeat
            }
            val index = rows.indexOfFirst { it.id == due.id }
            if (next != null) { rows[index] = next; count++ } else rows.removeAt(index)
        }
        lastIssuesByOwner[u] = issues.toList()
        // The budget ran out. More work only if this pass made progress: one that spent its
        // budget re-quarantining the same templates would only repeat itself (web parity).
        lastPassIncompleteByOwner[u] = count > 0
        return count
    }
    /** The most recent reconcile pass hit its per-pass budget with due work left (AUS-202). */
    fun catchUpIncomplete(u: String): Boolean = lastPassIncompleteByOwner[u] ?: false
    /**
     * Owner decision for a quarantined occurrence (web parity): move the template one
     * occurrence past [scheduledDate] without recording anything. No expense and no receipt
     * are written, so a skip can never create a duplicate. Applies only while the template is
     * unchanged since the owner saw it and still stuck on that date ("RECURRING_CONFLICT"),
     * so two devices can't skip twice.
     */
    suspend fun skipOccurrence(u: String, templateId: String, scheduledDate: String, expectedAt: Long, now: Long = System.currentTimeMillis()) {
        owned(u); val target=templates(u).document(templateId); target.get(Source.SERVER).await()
        db.runTransaction { tx ->
            owned(u); val snap=tx.get(target); check(snap.exists()) { "RECURRING_CONFLICT" }
            val template=RecurringTemplate.from(templateId,snap.data!!)
            check(template.updatedAt == expectedAt && template.nextDate == scheduledDate) { "RECURRING_CONFLICT" }
            require(template.valid()) { "INVALID_RECURRING_TEMPLATE" }
            val index=template.nextIndex+1; owned(u)
            tx.update(target,mapOf("nextIndex" to index,"nextDate" to Recurrence.date(template,index),"updatedAt" to maxOf(now,template.updatedAt+1))); Unit
        }.await()
        // The skipped issue is resolved; drop it so the warning doesn't wait for the next pass.
        lastIssuesByOwner[u]=(lastIssuesByOwner[u] ?: emptyList()).filterNot { it.templateId == templateId && it.scheduledDate == scheduledDate }
    }
    /** Occurrences quarantined by the most recent reconcile pass (web parity). */
    fun getRecurringIssues(u: String): List<RecurringIssue> = lastIssuesByOwner[u] ?: emptyList()
    suspend fun getReceipts(u: String, forBackup: Boolean = false): List<OccurrenceReceipt> {
        owned(u)
        val snap = db.collection("users").document(u).collection(FirestorePaths.OCCURRENCES_COLLECTION).get(Source.SERVER).await()
        owned(u)
        check(!forBackup || !snap.metadata.hasPendingWrites()) { "RECURRING_EXPORT_PENDING_WRITES" }
        return snap.documents.map { d ->
            OccurrenceReceipt(
                id = d.id,
                templateId = d.getString("templateId").orEmpty(),
                scheduledDate = d.getString("scheduledDate").orEmpty(),
                expenseId = d.getString("expenseId").orEmpty(),
                createdAt = d.getLong("createdAt") ?: 0L,
            )
        }
    }
    private fun restoreOpDoc(u: String) =
        db.collection("users").document(u).collection(FirestorePaths.META_COLLECTION).document(FirestorePaths.RESTORE_OPERATION_DOC)

    suspend fun restoreReceipts(
        u: String,
        receipts: List<OccurrenceReceipt>,
        fenceUpdate: (() -> Map<String, Any>)? = null,
        sealedReceipts: List<OccurrenceReceipt>? = null,
    ) {
        owned(u)
        if (receipts.isEmpty()) return
        val current = sealedReceipts ?: getReceipts(u)
        val existing = current.map { it.id }.toSet()
        val toWrite = receipts.filter { it.id !in existing }
        // Backstop for every restore path: a written receipt can never be corrected, so refuse
        // the whole set before the first batch. Receipts already stored (e.g. a rollback
        // re-offering legacy rows) are skipped above and never re-checked.
        OccurrenceReceipt.requireIdentities(toWrite)
        val maxCreatedAt = System.currentTimeMillis() + 240_000L
        for (chunk in toWrite.chunked(400)) {
            val batch = db.batch()
            for (r in chunk) {
                val ref = db.collection("users").document(u).collection(FirestorePaths.OCCURRENCES_COLLECTION).document(r.id)
                batch.set(ref, mapOf(
                    "templateId" to r.templateId,
                    "scheduledDate" to r.scheduledDate,
                    "expenseId" to r.expenseId,
                    "createdAt" to minOf(r.createdAt, maxCreatedAt),
                ))
            }
            fenceUpdate?.let { batch.update(restoreOpDoc(u), it()) }
            batch.commit().await()
        }
    }

    suspend fun restoreReceiptBatch(
        u: String,
        receipts: List<OccurrenceReceipt>,
        extraWrite: ((WriteBatch) -> Unit)? = null,
    ) {
        owned(u)
        val occurrences = db.collection("users").document(u).collection(FirestorePaths.OCCURRENCES_COLLECTION)
        val existing = mutableSetOf<String>()
        for (ids in receipts.map { it.id }.chunked(30)) {
            val snap = occurrences.whereIn(FieldPath.documentId(), ids).get(Source.SERVER).await()
            owned(u)
            for (doc in snap.documents) existing += doc.id
        }
        val toWrite = receipts.filter { it.id !in existing }
        OccurrenceReceipt.requireIdentities(toWrite)
        if (toWrite.isEmpty() && extraWrite == null) return
        val maxCreatedAt = System.currentTimeMillis() + 240_000L
        val batch = db.batch()
        for (r in toWrite) {
            batch.set(occurrences.document(r.id), mapOf(
                "templateId" to r.templateId,
                "scheduledDate" to r.scheduledDate,
                "expenseId" to r.expenseId,
                "createdAt" to minOf(r.createdAt, maxCreatedAt),
            ))
        }
        extraWrite?.invoke(batch)
        batch.commit().await()
    }

    suspend fun deleteExtraReceipts(
        u: String,
        keepIds: Set<String>,
        fenceUpdate: () -> Map<String, Any>,
        sealedReceipts: List<OccurrenceReceipt>? = null,
    ) {
        owned(u)
        val current = sealedReceipts ?: getReceipts(u)
        val toDelete = current.filter { it.id !in keepIds }
        for (chunk in toDelete.chunked(400)) {
            val batch = db.batch()
            for (r in chunk) {
                val ref = db.collection("users").document(u).collection(FirestorePaths.OCCURRENCES_COLLECTION).document(r.id)
                batch.delete(ref)
            }
            batch.update(restoreOpDoc(u), fenceUpdate())
            batch.commit().await()
        }
    }

    suspend fun restoreTemplate(
        u: String,
        template: RecurringTemplate?,
        templateId: String,
        fenceUpdate: (() -> Map<String, Any>)? = null,
        extraWrite: ((Transaction) -> Unit)? = null,
    ) {
        owned(u)
        val target = templates(u).document(templateId)
        target.get(Source.SERVER).await()
        db.runTransaction { tx ->
            owned(u)
            val old = tx.get(target)
            val previous = if (old.exists()) RecurringTemplate.from(old.id, old.data!!) else null
            if (template == null) {
                if (previous != null) {
                    val catRef = category(u, previous.categoryId)
                    val cat = tx.get(catRef)
                    owned(u)
                    tx.update(catRef, mapOf(
                        "recurringTemplateCount" to maxOf(0, (cat.getLong("recurringTemplateCount") ?: 0) - 1),
                        "recurringMutationId" to templateId,
                    ))
                    tx.delete(target)
                    fenceUpdate?.let { tx.update(restoreOpDoc(u), it()) }
                }
                return@runTransaction
            }
            require(template.valid()) { "INVALID_RECURRING_TEMPLATE" }
            val newCategory = category(u, template.categoryId)
            val newCat = tx.get(newCategory)
            eligible(newCat.data, template.transactionType)
            val oldCategory = previous?.takeIf { it.categoryId != template.categoryId }?.let { category(u, it.categoryId) }
            val oldCat = oldCategory?.let { tx.get(it) }
            owned(u)
            if (previous == null || previous.categoryId != template.categoryId) {
                tx.update(newCategory, mapOf(
                    "recurringTemplateCount" to ((newCat.getLong("recurringTemplateCount") ?: 0) + 1),
                    "recurringMutationId" to template.id,
                ))
            }
            if (oldCategory != null) {
                tx.update(oldCategory, mapOf(
                    "recurringTemplateCount" to maxOf(0, (oldCat!!.getLong("recurringTemplateCount") ?: 0) - 1),
                    "recurringMutationId" to template.id,
                ))
            }
            val now = System.currentTimeMillis()
            val clampedTemplateUpdatedAt = minOf(template.updatedAt, now + 240_000L)
            val nextCreatedAt = previous?.createdAt ?: minOf(template.createdAt, now + 240_000L)
            val nextUpdatedAt = maxOf(clampedTemplateUpdatedAt, nextCreatedAt, (previous?.updatedAt ?: 0) + 1, now)
            val next = template.copy(createdAt = nextCreatedAt, updatedAt = nextUpdatedAt)
            tx.set(target, next.payload())
            fenceUpdate?.let { tx.update(restoreOpDoc(u), it()) }
            extraWrite?.invoke(tx)
            Unit
        }.await()
    }
}
