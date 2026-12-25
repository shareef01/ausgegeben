package com.aus.ausgegeben.data

/** Narrow account-lifecycle surface used by Settings' delete-account flow (easy to fake in unit tests). */
interface AccountActions {
    /** True when the permanent deletion tombstone has frozen the account. */
    suspend fun isAccountDeletionPending(): Boolean
    suspend fun isAccountDeletionPending(targetUid: String?): Boolean = isAccountDeletionPending()

    suspend fun markAccountDeletionPending(): Result<Unit>

    suspend fun deleteAllUserData(): Result<Unit>

    /** Clears account preferences after cloud deletion and reports retained SDK storage. */
    suspend fun clearAccountLocalState(deletedUid: String): Result<Unit>
}
