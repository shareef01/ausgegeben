package com.aus.ausgegeben.data

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import com.aus.ausgegeben.data.entity.Expense
import com.google.firebase.firestore.DocumentSnapshot
import com.google.firebase.firestore.FieldPath
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.ListenerRegistration
import com.google.firebase.firestore.MetadataChanges
import com.google.firebase.firestore.Query
import com.google.firebase.firestore.Source
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withContext
import java.util.concurrent.ConcurrentHashMap

/**
 * Bounded, resumable All-Time expense history store for Android (PE-11).
 *
 * Mirrors `web/src/services/allTimeHistoryStore.ts`:
 * 1. Per-UID persistent SQLite corpus (`SQLiteOpenHelper`, zero extra dependencies).
 * 2. Bounded, resumable `orderBy(documentId())` backfill (500 rows/page) checkpointed
 *    atomically after every page so interruptions or Spark quota windows never restart from 0.
 * 3. Live delta listeners for creates/edits (`updatedAt >= watermark`) and soft-deletes
 *    (`deleted == true`), attached only once backfill completes, plus automatic invalidation
 *    when `meta/restoreOperation` advances to a new terminal recovery generation.
 * 4. Warm session retention across `This Month` <-> `All Time` switches (0 reads on toggle).
 */
internal class AllTimeHistoryStore(
    private val firestoreProvider: () -> FirebaseFirestore,
    private val currentUidProvider: () -> String?,
    private val expenseFromDoc: (DocumentSnapshot) -> Expense?,
    private var persistence: HistoryPersistence,
) {
    companion object {
        const val BACKFILL_PAGE_SIZE = 500L
    }

    data class HistoryMeta(
        val uid: String,
        val recoveryGeneration: String = "",
        val backfillAfterId: String? = null,
        val backfillComplete: Boolean = false,
        val watermarkUpdatedAt: Long = 0L,
    )

    data class SnapshotState(
        val items: List<Expense>,
        val error: Boolean,
        val incomplete: Boolean,
    )

    data class FaultHooks(
        val pageSize: Long = BACKFILL_PAGE_SIZE,
        val beforeBackfillPage: (suspend (afterId: String?, pageIndex: Int) -> Unit)? = null,
        val onBackfillPage: ((count: Int) -> Unit)? = null,
    )

    interface HistoryPersistence {
        suspend fun load(uid: String): Pair<HistoryMeta?, List<Expense>>
        suspend fun savePage(uid: String, meta: HistoryMeta, upserts: List<Expense>, deleteIds: List<String>)
        suspend fun clear(uid: String): Boolean
    }

    class MemoryHistoryPersistence : HistoryPersistence {
        private val lock = Any()
        private val metas = mutableMapOf<String, HistoryMeta>()
        private val rows = mutableMapOf<String, MutableMap<String, Expense>>()

        override suspend fun load(uid: String): Pair<HistoryMeta?, List<Expense>> = synchronized(lock) {
            metas[uid] to rows[uid]?.values?.toList().orEmpty()
        }

        override suspend fun savePage(uid: String, meta: HistoryMeta, upserts: List<Expense>, deleteIds: List<String>) {
            synchronized(lock) {
                metas[uid] = meta
                val map = rows.getOrPut(uid) { mutableMapOf() }
                for (e in upserts) map[e.id] = e.copy(hasPendingWrites = false)
                for (id in deleteIds) map.remove(id)
            }
        }

        override suspend fun clear(uid: String): Boolean {
            synchronized(lock) {
                metas.remove(uid)
                rows.remove(uid)
            }
            return true
        }
    }

    class SqliteHistoryPersistence(context: Context) :
        SQLiteOpenHelper(context.applicationContext, DB_NAME, null, DB_VERSION),
        HistoryPersistence {

        companion object {
            private const val DB_NAME = "ausgegeben_all_time_history_v1.db"
            private const val DB_VERSION = 1
            private const val TABLE_META = "history_meta"
            private const val TABLE_EXPENSES = "history_expenses"
        }

        override fun onCreate(db: SQLiteDatabase) {
            db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS $TABLE_META (
                    uid TEXT PRIMARY KEY,
                    recovery_generation TEXT NOT NULL,
                    backfill_after_id TEXT,
                    backfill_complete INTEGER NOT NULL,
                    watermark_updated_at INTEGER NOT NULL
                )
                """.trimIndent(),
            )
            db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS $TABLE_EXPENSES (
                    uid TEXT NOT NULL,
                    id TEXT NOT NULL,
                    amount REAL NOT NULL,
                    date_millis INTEGER NOT NULL,
                    category_id TEXT NOT NULL,
                    note TEXT NOT NULL,
                    transaction_type TEXT NOT NULL,
                    PRIMARY KEY (uid, id)
                )
                """.trimIndent(),
            )
        }

        override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
            db.execSQL("DROP TABLE IF EXISTS $TABLE_META")
            db.execSQL("DROP TABLE IF EXISTS $TABLE_EXPENSES")
            onCreate(db)
        }

        override suspend fun load(uid: String): Pair<HistoryMeta?, List<Expense>> = withContext(Dispatchers.IO) {
            runCatching {
                val db = readableDatabase
                val meta = db.query(
                    TABLE_META,
                    arrayOf("recovery_generation", "backfill_after_id", "backfill_complete", "watermark_updated_at"),
                    "uid = ?",
                    arrayOf(uid),
                    null, null, null,
                ).use { c ->
                    if (!c.moveToFirst()) null else HistoryMeta(
                        uid = uid,
                        recoveryGeneration = c.getString(0),
                        backfillAfterId = if (c.isNull(1)) null else c.getString(1),
                        backfillComplete = c.getInt(2) != 0,
                        watermarkUpdatedAt = c.getLong(3),
                    )
                }
                val list = mutableListOf<Expense>()
                db.query(
                    TABLE_EXPENSES,
                    arrayOf("id", "amount", "date_millis", "category_id", "note", "transaction_type"),
                    "uid = ?",
                    arrayOf(uid),
                    null, null, null,
                ).use { c ->
                    while (c.moveToNext()) {
                        list += Expense(
                            id = c.getString(0),
                            amount = c.getDouble(1),
                            dateMillis = c.getLong(2),
                            categoryId = c.getString(3),
                            note = c.getString(4),
                            transactionType = c.getString(5),
                        )
                    }
                }
                meta to list
            }.getOrElse { null to emptyList<Expense>() }
        }

        override suspend fun savePage(
            uid: String,
            meta: HistoryMeta,
            upserts: List<Expense>,
            deleteIds: List<String>,
        ) = withContext(Dispatchers.IO) {
            runCatching {
                val db = writableDatabase
                db.beginTransaction()
                try {
                    val metaValues = ContentValues().apply {
                        put("uid", uid)
                        put("recovery_generation", meta.recoveryGeneration)
                        if (meta.backfillAfterId != null) put("backfill_after_id", meta.backfillAfterId)
                        else putNull("backfill_after_id")
                        put("backfill_complete", if (meta.backfillComplete) 1 else 0)
                        put("watermark_updated_at", meta.watermarkUpdatedAt)
                    }
                    db.insertWithOnConflict(TABLE_META, null, metaValues, SQLiteDatabase.CONFLICT_REPLACE)
                    for (e in upserts) {
                        val rowValues = ContentValues().apply {
                            put("uid", uid)
                            put("id", e.id)
                            put("amount", e.amount)
                            put("date_millis", e.dateMillis)
                            put("category_id", e.categoryId)
                            put("note", e.note)
                            put("transaction_type", e.transactionType)
                        }
                        db.insertWithOnConflict(TABLE_EXPENSES, null, rowValues, SQLiteDatabase.CONFLICT_REPLACE)
                    }
                    for (id in deleteIds) {
                        db.delete(TABLE_EXPENSES, "uid = ? AND id = ?", arrayOf(uid, id))
                    }
                    db.setTransactionSuccessful()
                } finally {
                    db.endTransaction()
                }
            }
            Unit
        }

        override suspend fun clear(uid: String): Boolean = withContext(Dispatchers.IO) {
            runCatching {
                val db = writableDatabase
                db.beginTransaction()
                try {
                    db.delete(TABLE_META, "uid = ?", arrayOf(uid))
                    db.delete(TABLE_EXPENSES, "uid = ?", arrayOf(uid))
                    db.setTransactionSuccessful()
                } finally {
                    db.endTransaction()
                }
                true
            }.getOrElse { false }
        }
    }

    private class Session(
        val uid: String,
        val db: FirebaseFirestore,
        var faultHooks: FaultHooks?,
    ) {
        val rows = ConcurrentHashMap<String, Expense>()
        val subscribers = ConcurrentHashMap.newKeySet<(SnapshotState) -> Unit>()
        val backfillMutex = Mutex()
        @Volatile var meta = HistoryMeta(uid = uid)
        @Volatile var hydratedFromStore = false
        @Volatile var hasError = false
        @Volatile var deltaFromCache = false
        @Volatile var disposed = false
        @Volatile var unsubDelta: ListenerRegistration? = null
        @Volatile var unsubDeleted: ListenerRegistration? = null
        @Volatile var unsubRecovery: ListenerRegistration? = null
        @Volatile var deltaWatermark: Long? = null
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val sessions = ConcurrentHashMap<String, Session>()

    internal fun setPersistenceForTests(custom: HistoryPersistence) {
        resetInMemoryForTests()
        persistence = custom
    }

    internal fun resetInMemoryForTests() {
        for (uid in sessions.keys.toList()) disposeSession(uid)
    }

    private fun sortedRows(session: Session): List<Expense> =
        session.rows.values.sortedWith(
            compareByDescending<Expense> { it.dateMillis }.thenByDescending { it.id },
        )

    private fun emit(session: Session) {
        if (session.disposed || session.subscribers.isEmpty()) return
        val state = SnapshotState(
            items = sortedRows(session),
            error = session.hasError,
            incomplete = !session.meta.backfillComplete || session.deltaFromCache,
        )
        for (cb in session.subscribers) cb(state)
    }

    private fun detachListeners(session: Session) {
        session.unsubDelta?.remove(); session.unsubDelta = null
        session.unsubDeleted?.remove(); session.unsubDeleted = null
        session.unsubRecovery?.remove(); session.unsubRecovery = null
        session.deltaWatermark = null
    }

    private fun disposeSession(uid: String) {
        val session = sessions.remove(uid) ?: return
        session.disposed = true
        detachListeners(session)
        session.subscribers.clear()
        session.rows.clear()
    }

    private suspend fun readCurrentGeneration(db: FirebaseFirestore, uid: String): String {
        val ref = db.collection("users").document(uid)
            .collection(FirestorePaths.META_COLLECTION).document(FirestorePaths.RESTORE_OPERATION_DOC)
        return runCatching { expenseRecoveryGeneration(ref.get(Source.SERVER).await()) }
            .recoverCatching { expenseRecoveryGeneration(ref.get().await()) }
            .getOrElse { "" }
    }

    private fun attachDeltaListeners(session: Session) {
        if (session.disposed || !session.meta.backfillComplete) return
        val expCol = session.db.collection("users").document(session.uid)
            .collection(FirestorePaths.EXPENSES_COLLECTION)

        if (session.deltaWatermark != session.meta.watermarkUpdatedAt || session.unsubDelta == null) {
            session.unsubDelta?.remove()
            session.deltaWatermark = session.meta.watermarkUpdatedAt
            val deltaQuery = expCol
                .whereGreaterThanOrEqualTo("updatedAt", session.meta.watermarkUpdatedAt)
                .orderBy("updatedAt", Query.Direction.ASCENDING)
            session.unsubDelta = deltaQuery.addSnapshotListener(MetadataChanges.INCLUDE) { snap, error ->
                if (session.disposed) return@addSnapshotListener
                if (error != null) {
                    session.hasError = true
                    session.deltaFromCache = true
                    emit(session)
                    return@addSnapshotListener
                }
                if (snap == null) return@addSnapshotListener
                session.deltaFromCache = snap.metadata.isFromCache
                session.hasError = false
                val upserts = mutableListOf<Expense>()
                val deletes = mutableListOf<String>()
                var maxUpdated = session.meta.watermarkUpdatedAt
                for (doc in snap.documents) {
                    val parsed = expenseFromDoc(doc) ?: continue
                    val updatedAt = doc.getLong("updatedAt") ?: 0L
                    if (!doc.metadata.hasPendingWrites() && updatedAt > maxUpdated) {
                        maxUpdated = updatedAt
                    }
                    if (parsed.deleted) {
                        if (session.rows.remove(doc.id) != null) deletes += doc.id
                    } else {
                        session.rows[doc.id] = parsed
                        if (!doc.metadata.hasPendingWrites()) upserts += parsed
                    }
                }
                if (maxUpdated > session.meta.watermarkUpdatedAt) {
                    session.meta = session.meta.copy(watermarkUpdatedAt = maxUpdated)
                }
                if (upserts.isNotEmpty() || deletes.isNotEmpty()) {
                    scope.launch { persistence.savePage(session.uid, session.meta, upserts, deletes) }
                }
                emit(session)
            }
        }

        if (session.unsubDeleted == null) {
            session.unsubDeleted = expCol.whereEqualTo("deleted", true)
                .addSnapshotListener(MetadataChanges.INCLUDE) { snap, _ ->
                    if (session.disposed || snap == null) return@addSnapshotListener
                    val removed = mutableListOf<String>()
                    for (doc in snap.documents) {
                        if (session.rows.remove(doc.id) != null) removed += doc.id
                    }
                    if (removed.isNotEmpty()) {
                        scope.launch { persistence.savePage(session.uid, session.meta, emptyList(), removed) }
                        emit(session)
                    }
                }
        }

        if (session.unsubRecovery == null) {
            val restoreRef = session.db.collection("users").document(session.uid)
                .collection(FirestorePaths.META_COLLECTION).document(FirestorePaths.RESTORE_OPERATION_DOC)
            session.unsubRecovery = restoreRef.addSnapshotListener { snap, _ ->
                if (session.disposed || snap == null) return@addSnapshotListener
                val phase = snap.getString("phase")
                if (phase != "COMPLETED" && phase != "ROLLED_BACK") return@addSnapshotListener
                val nextGen = expenseRecoveryGeneration(snap)
                if (nextGen != session.meta.recoveryGeneration) {
                    scope.launch { invalidateAndRescan(session, nextGen) }
                }
            }
        }
    }

    private suspend fun invalidateAndRescan(session: Session, nextGen: String) {
        if (session.disposed) return
        detachListeners(session)
        session.rows.clear()
        session.meta = HistoryMeta(uid = session.uid, recoveryGeneration = nextGen)
        persistence.clear(session.uid)
        persistence.savePage(session.uid, session.meta, emptyList(), emptyList())
        emit(session)
        if (session.subscribers.isNotEmpty()) runBackfill(session)
    }

    private suspend fun runBackfill(session: Session) {
        if (session.disposed) return
        session.backfillMutex.withLock {
            if (session.disposed) return
            try {
                if (!session.hydratedFromStore) {
                    val (savedMeta, savedRows) = persistence.load(session.uid)
                    if (session.disposed) return
                    if (savedMeta != null) {
                        session.meta = savedMeta
                        for (e in savedRows) session.rows[e.id] = e
                    }
                    session.hydratedFromStore = true
                    emit(session)
                }

                val currentGen = readCurrentGeneration(session.db, session.uid)
                if (session.disposed) return
                if (currentGen != session.meta.recoveryGeneration) {
                    session.rows.clear()
                    session.meta = HistoryMeta(uid = session.uid, recoveryGeneration = currentGen)
                    persistence.clear(session.uid)
                    persistence.savePage(session.uid, session.meta, emptyList(), emptyList())
                    emit(session)
                }

                val expCol = session.db.collection("users").document(session.uid)
                    .collection(FirestorePaths.EXPENSES_COLLECTION)
                val pageSize = session.faultHooks?.pageSize ?: BACKFILL_PAGE_SIZE
                var pageIndex = 0

                while (!session.meta.backfillComplete && !session.disposed) {
                    if (currentUidProvider() != session.uid) return
                    session.faultHooks?.beforeBackfillPage?.invoke(session.meta.backfillAfterId, pageIndex)
                    var q: Query = expCol.orderBy(FieldPath.documentId())
                    session.meta.backfillAfterId?.let { q = q.startAfter(it) }
                    val snap = q.limit(pageSize).get(Source.SERVER).await()
                    if (session.disposed) return
                    session.faultHooks?.onBackfillPage?.invoke(snap.size())

                    val upserts = mutableListOf<Expense>()
                    val deletes = mutableListOf<String>()
                    var maxUpdated = session.meta.watermarkUpdatedAt
                    for (doc in snap.documents) {
                        val parsed = expenseFromDoc(doc) ?: continue
                        val updatedAt = doc.getLong("updatedAt") ?: 0L
                        if (updatedAt > maxUpdated) maxUpdated = updatedAt
                        if (parsed.deleted) {
                            session.rows.remove(doc.id)
                            deletes += doc.id
                        } else {
                            session.rows[doc.id] = parsed
                            upserts += parsed
                        }
                    }

                    val complete = snap.size() < pageSize
                    val nextAfterId = if (complete) session.meta.backfillAfterId else snap.documents.last().id
                    session.meta = session.meta.copy(
                        backfillAfterId = nextAfterId,
                        backfillComplete = complete,
                        watermarkUpdatedAt = maxUpdated,
                    )
                    session.hasError = false
                    persistence.savePage(session.uid, session.meta, upserts, deletes)
                    emit(session)
                    pageIndex += 1
                }

                if (!session.disposed && session.meta.backfillComplete) {
                    attachDeltaListeners(session)
                }
            } catch (_: Throwable) {
                if (session.disposed) return
                session.hasError = true
                emit(session)
            }
        }
    }

    fun observe(uid: String, faultHooks: FaultHooks? = null): Flow<SnapshotState> = callbackFlow {
        val db = firestoreProvider()
        for (existingUid in sessions.keys.toList()) {
            if (existingUid != uid) disposeSession(existingUid)
        }
        val existing = sessions[uid]
        val session = if (existing == null || existing.db !== db) {
            if (existing != null) disposeSession(uid)
            Session(uid, db, faultHooks).also { sessions[uid] = it }
        } else {
            if (faultHooks != null) existing.faultHooks = faultHooks
            existing
        }
        val listener: (SnapshotState) -> Unit = { state -> trySend(state) }
        session.subscribers.add(listener)

        if (session.hydratedFromStore && session.meta.backfillComplete) {
            trySend(SnapshotState(sortedRows(session), session.hasError, session.deltaFromCache))
            attachDeltaListeners(session)
        } else {
            scope.launch { runBackfill(session) }
        }

        awaitClose {
            session.subscribers.remove(listener)
        }
    }

    fun getCompleteCorpus(uid: String): List<Expense>? {
        val session = sessions[uid] ?: return null
        if (session.disposed || !session.meta.backfillComplete) return null
        return sortedRows(session)
    }

    suspend fun refresh(uid: String) {
        val session = sessions[uid] ?: return
        if (session.disposed) return
        val gen = readCurrentGeneration(session.db, uid)
        invalidateAndRescan(session, gen)
    }

    suspend fun clear(uid: String): Boolean {
        disposeSession(uid)
        return persistence.clear(uid)
    }
}
