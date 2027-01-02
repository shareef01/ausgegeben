package com.aus.ausgegeben.data

import com.aus.ausgegeben.data.entity.Expense
import kotlinx.coroutines.CancellationException

/**
 * One unresolved expense submission attempt: the operation id minted by
 * [TransactionPreferences.beginExpenseSubmission] and the wall-clock time it was
 * minted. Identity here is the *attempt*, never the expense's field values (DATA-1).
 *
 * The journal holds EVERY unresolved attempt (DATA-2): a second Save must never
 * overwrite the bookkeeping of a first attempt that has not resolved yet, or a process
 * death after the first write acknowledged would leave it unreconcilable — both
 * documents would exist remotely while only the second's bookkeeping survived locally.
 * The deterministic Firestore document id only deduplicates retries of the same
 * attempt; it cannot deduplicate attempt A against attempt B.
 *
 * [content] is the transaction itself, kept until the *server* has it (SYNC-001). The
 * server can refuse a queued write after a restart, when nothing is listening any more;
 * [refused] then marks the only copy left, which stays until the user saves or discards it.
 *
 * With a [change], the entry is an edit or a deletion of a stored transaction instead, and
 * [content] is that transaction as the user last saw it, with its document id.
 */
data class PendingExpenseOperation(
    val operationId: String,
    val createdAt: Long,
    val content: Expense? = null,
    val refused: Boolean = false,
    val change: ExpenseChange? = null,
)

/** What an edit or a deletion did to a stored transaction; a deletion changes no [fields]. */
data class ExpenseChange(
    val documentId: String,
    val deleted: Boolean = false,
    val fields: Set<String> = emptySet(),
)

/**
 * Storage-agnostic policy for the pending-submission journal, shared verbatim by the
 * production DataStore-backed implementation ([PreferenceManager]) and by test fakes,
 * so the two cannot drift: a fake must never support semantics the real implementation
 * lacks — the original single-slot journal bug was masked in tests by exactly that
 * (a list-backed fake next to a single-slot production implementation).
 */
object PendingExpenseJournal {
    /**
     * Purely a cleanup grace period — see [resolvedForRemoval]. An entry younger than
     * this is left alone on the chance its write is still in flight; it is never reused
     * to identify a submission, so this value can neither reintroduce nor fix a
     * correctness bug (DATA-1).
     */
    const val ENTRY_TTL_MS = 24 * 60 * 60 * 1000L

    /** Add one operation, replacing an entry with the same id; all others are untouched. */
    fun append(
        entries: List<PendingExpenseOperation>,
        operation: PendingExpenseOperation,
    ): List<PendingExpenseOperation> = complete(entries, operation.operationId) + operation

    /** The save failed in front of the user, so its content must not resurface later. */
    fun dropContent(
        entries: List<PendingExpenseOperation>,
        operationId: String,
    ): List<PendingExpenseOperation> = entries.map {
        if (it.operationId == operationId) it.copy(content = null, refused = false) else it
    }

    /** The server refused a queued write. Without content there is nothing left to offer. */
    fun refuse(
        entries: List<PendingExpenseOperation>,
        operationId: String,
    ): List<PendingExpenseOperation> = entries.mapNotNull {
        if (it.operationId != operationId) it else it.takeIf { e -> e.content != null }?.copy(refused = true)
    }

    /**
     * [operationId], the change [newer], is saved: drop what it replaces from earlier changes
     * to the same transaction, because the newer values are what the user wants now.
     */
    fun supersede(
        entries: List<PendingExpenseOperation>,
        operationId: String,
        newer: ExpenseChange,
    ): List<PendingExpenseOperation> {
        val savedAt = entries.find { it.operationId == operationId }?.createdAt ?: Long.MAX_VALUE
        return entries.mapNotNull { older ->
            val change = older.change
            if (change?.documentId != newer.documentId || older.operationId == operationId || older.createdAt > savedAt) {
                return@mapNotNull older
            }
            val fields = change.fields - newer.fields
            if (newer.deleted || (!change.deleted && fields.isEmpty())) null
            else older.copy(change = change.copy(fields = fields))
        }
    }

    /**
     * Remove exactly one operation by id. A late completion of A (its write landing
     * after B already began) removes only A — never B's entry.
     */
    fun complete(
        entries: List<PendingExpenseOperation>,
        operationId: String,
    ): List<PendingExpenseOperation> = entries.filterNot { it.operationId == operationId }

    /**
     * Decide which entries reconciliation may drop:
     *
     * - the operation's document already exists server-side — the write landed; the
     *   entry is bookkeeping only and is removed;
     * - the entry has no content and is older than [ENTRY_TTL_MS] — its write never landed
     *   (or its outcome stayed ambiguous past any realistic in-flight window), so it is
     *   abandoned, never resubmitted;
     * - everything else may still be genuinely in flight and is kept.
     *
     * Server existence is checked independently per operation id. An [exists] failure
     * is treated as "not written" (the entry stays and is retried on the next
     * reconciliation); cancellation always propagates. Returns the entries to remove.
     */
    suspend fun resolvedForRemoval(
        entries: Collection<PendingExpenseOperation>,
        nowMs: Long,
        expireUnconfirmed: Boolean = true,
        exists: suspend (String) -> Boolean,
    ): List<PendingExpenseOperation> = entries.filter { entry ->
        val alreadyWritten = try {
            exists(entry.operationId)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            false
        }
        alreadyWritten || (expireUnconfirmed && entry.content == null && nowMs - entry.createdAt > ENTRY_TTL_MS)
    }
}
