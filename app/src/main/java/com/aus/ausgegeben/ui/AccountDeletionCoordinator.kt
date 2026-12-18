package com.aus.ausgegeben.ui

import com.aus.ausgegeben.data.AccountActions
import com.aus.ausgegeben.data.auth.AccountDeletionAuth
import com.aus.ausgegeben.data.auth.AuthRepository
import com.aus.ausgegeben.util.runSuspendCatching
import com.google.firebase.auth.FirebaseAuthRecentLoginRequiredException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.withContext

data class AccountDeletionUiState(
    val pending: Boolean = false,
    val deleting: Boolean = false,
) {
    val busy: Boolean get() = deleting
}

enum class AccountDeletionToast {
    DELETED_OK,
    LOCAL_DATA_REMAINS,
    INCOMPLETE,
    FAILED,
    TOO_MANY,
    NEEDS_REAUTH,
}

sealed class DeleteAccountOutcome {
    data object Success : DeleteAccountOutcome()
    data object WrongPassword : DeleteAccountOutcome()
    data class Closed(val toast: AccountDeletionToast) : DeleteAccountOutcome()
}

/**
 * Account-deletion lifecycle extracted from Settings so the irreversible sequence
 * (reauth → freeze → verified cloud wipe → Auth delete → local erase)
 * and recovery can be unit-tested.
 */
class AccountDeletionCoordinator(
    private val account: AccountActions,
    private val auth: AccountDeletionAuth,
) {
    private val _state = MutableStateFlow(AccountDeletionUiState())
    val state: StateFlow<AccountDeletionUiState> = _state.asStateFlow()

    /**
     * Re-reads the deletion marker. Offline with no cached copy, the read throws; Settings
     * calls this on open, so that used to crash the app. On failure keep the last known value.
     */
    suspend fun refresh(signedIn: Boolean) {
        if (!signedIn) {
            _state.update { it.copy(pending = false) }
            return
        }
        runSuspendCatching { account.isAccountDeletionPending() }
            .onSuccess { pending -> _state.update { it.copy(pending = pending) } }
    }

    suspend fun deleteAccount(password: String): DeleteAccountOutcome {
        _state.update { it.copy(deleting = true) }
        try {
            val deletedUid = auth.currentAccountUid()
                ?: return DeleteAccountOutcome.Closed(AccountDeletionToast.FAILED)
            val reauth = auth.reauthenticate(password)
            if (reauth.isFailure) {
                return when (reauth.exceptionOrNull()?.message) {
                    AuthRepository.WRONG_PASSWORD -> DeleteAccountOutcome.WrongPassword
                    AuthRepository.TOO_MANY_ATTEMPTS ->
                        DeleteAccountOutcome.Closed(AccountDeletionToast.TOO_MANY)
                    else -> DeleteAccountOutcome.Closed(AccountDeletionToast.FAILED)
                }
            }
            if (auth.currentAccountUid() != deletedUid) {
                return DeleteAccountOutcome.Closed(AccountDeletionToast.FAILED)
            }
            val marked = account.markAccountDeletionPending()
            if (marked.isFailure) {
                return DeleteAccountOutcome.Closed(AccountDeletionToast.INCOMPLETE)
            }
            _state.update { it.copy(pending = true) }

            // All Firestore operations are server-acknowledged. An interruption leaves the
            // permanent marker in place and a later reauthenticated attempt resumes safely.
            if (auth.currentAccountUid() != deletedUid) {
                return DeleteAccountOutcome.Closed(AccountDeletionToast.INCOMPLETE)
            }
            val wiped = account.deleteAllUserData()
            if (wiped.isFailure) {
                return DeleteAccountOutcome.Closed(AccountDeletionToast.INCOMPLETE)
            }
            val deleted = auth.deleteAccount(deletedUid)
            var localCleanupFailed = false
            if (deleted.isSuccess) {
                // Deleting the Auth identity transitions authState -> null immediately,
                // which can unmount SettingsScreen and cancel its composition scope.
                // The captured UID still identifies the journal after Firebase clears Auth.
                localCleanupFailed = withContext(NonCancellable) {
                    account.clearAccountLocalState(deletedUid).isFailure
                }
            }
            return deleted.fold(
                onSuccess = {
                    _state.update { it.copy(pending = false) }
                    if (localCleanupFailed) {
                        DeleteAccountOutcome.Closed(AccountDeletionToast.LOCAL_DATA_REMAINS)
                    } else {
                        DeleteAccountOutcome.Success
                    }
                },
                onFailure = { error ->
                    // A partial client wipe leaves the tombstone in place. Treat it as
                    // pending until the next reauthenticated attempt resumes.
                    _state.update { it.copy(pending = true) }
                    val toast = when {
                        error is FirebaseAuthRecentLoginRequiredException ->
                            AccountDeletionToast.NEEDS_REAUTH
                        else -> AccountDeletionToast.INCOMPLETE
                    }
                    DeleteAccountOutcome.Closed(toast)
                },
            )
        } finally {
            _state.update { it.copy(deleting = false) }
        }
    }
}
