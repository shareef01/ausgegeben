package com.aus.ausgegeben.data

import com.google.firebase.firestore.FirebaseFirestore
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import javax.inject.Inject
import javax.inject.Singleton

/** Holds the SDK instance across account changes so its queued writes are retained. */
@Singleton
class FirestoreClient @Inject constructor() {
    companion object {
        const val CACHE_SIZE_BYTES = 100L * 1024L * 1024L

        /** Host loopback as seen from the Android emulator. */
        const val EMULATOR_HOST = "10.0.2.2"
    }

    private val expenseWriteLock = Mutex()
    private val db: FirebaseFirestore = FirebaseFirestore.getInstance()

    fun get(): FirebaseFirestore = db

    // Keep expense submissions out of the window between draining the queue and sign-out.
    suspend fun <T> withExpenseWriteLock(action: suspend () -> T): T =
        expenseWriteLock.withLock { action() }

}

/** There is no public SDK proof that all persisted queues on this installation are empty. */
class FirestoreStorageRetainedException : IllegalStateException("firestore_storage_retained")
