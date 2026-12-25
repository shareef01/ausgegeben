package com.aus.ausgegeben.ui

import com.aus.ausgegeben.data.AccountActions
import com.aus.ausgegeben.data.auth.AccountDeletionAuth
import com.aus.ausgegeben.data.auth.AuthRepository
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.cancel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AccountDeletionCoordinatorTest {

    private class FakeAccount : AccountActions {
        var pending = false
        var pendingReadFails = false
        var localClearFails = false
        var markResult: Result<Unit> = Result.success(Unit)
        var wipeResult: Result<Unit> = Result.success(Unit)
        var markCalls = 0
        var wipeCalls = 0

        override suspend fun isAccountDeletionPending(): Boolean {
            if (pendingReadFails) throw IllegalStateException("Failed to get document because the client is offline.")
            return pending
        }
        override suspend fun markAccountDeletionPending(): Result<Unit> {
            markCalls += 1
            if (markResult.isSuccess) pending = true
            return markResult
        }
        override suspend fun deleteAllUserData(): Result<Unit> {
            wipeCalls += 1
            return wipeResult
        }
        var localStateCleared = 0
        var clearedUid: String? = null
        override suspend fun clearAccountLocalState(deletedUid: String): Result<Unit> {
            clearedUid = deletedUid
            localStateCleared += 1
            return if (localClearFails) {
                Result.failure(IllegalStateException("local clear"))
            } else {
                Result.success(Unit)
            }
        }
    }

    private class FakeAuth : AccountDeletionAuth {
        var reauthResult: Result<Unit> = Result.success(Unit)
        var deleteResult: Result<Unit> = Result.success(Unit)
        var deleteCalls = 0

        private var uid: String? = "deletion-owner"
        override fun currentAccountUid(): String? = uid
        override suspend fun reauthenticate(password: String): Result<Unit> = reauthResult
        override suspend fun deleteAccount(expectedUid: String): Result<Unit> {
            deleteCalls += 1
            if (deleteResult.isSuccess) uid = null
            return deleteResult
        }
    }

    @Test
    fun refresh_surfacesPendingMarker() = runTest {
        val account = FakeAccount().apply { pending = true }
        val coordinator = AccountDeletionCoordinator(account, FakeAuth())
        coordinator.refresh(signedIn = true)
        assertTrue(coordinator.state.value.pending)
        coordinator.refresh(signedIn = false)
        assertFalse(coordinator.state.value.pending)
    }

    /** Settings refreshes on open; offline the marker read throws, which used to crash the app. */
    @Test
    fun refresh_offline_keepsLastKnownValueInsteadOfThrowing() = runTest {
        val account = FakeAccount().apply { pending = true }
        val coordinator = AccountDeletionCoordinator(account, FakeAuth())
        coordinator.refresh(signedIn = true)
        account.pendingReadFails = true
        coordinator.refresh(signedIn = true)
        assertTrue(coordinator.state.value.pending)
    }

    @Test
    fun deleteAccount_wrongPassword_doesNotWipe() = runTest {
        val account = FakeAccount()
        val auth = FakeAuth().apply {
            reauthResult = Result.failure(IllegalStateException(AuthRepository.WRONG_PASSWORD))
        }
        val coordinator = AccountDeletionCoordinator(account, auth)
        assertEquals(DeleteAccountOutcome.WrongPassword, coordinator.deleteAccount("x"))
        assertEquals(0, auth.deleteCalls)
        assertEquals(0, account.markCalls)
        assertEquals(0, account.wipeCalls)
        assertFalse(coordinator.state.value.pending)
    }

    @Test
    fun deleteAccount_cancellationRemainsCancellationAndDoesNotWipe() = runTest {
        val account = FakeAccount()
        val auth = object : AccountDeletionAuth {
            override fun currentAccountUid(): String = "deletion-owner"
            override suspend fun reauthenticate(password: String): Result<Unit> {
                throw CancellationException("cancelled")
            }
            override suspend fun deleteAccount(expectedUid: String): Result<Unit> = Result.success(Unit)
        }
        val coordinator = AccountDeletionCoordinator(account, auth)
        var cancelled = false
        try {
            coordinator.deleteAccount("x")
        } catch (_: CancellationException) {
            cancelled = true
        }
        assertTrue(cancelled)
    }

    @Test
    fun deleteAccount_authDeleteFailure_setsPending() = runTest {
        val account = FakeAccount()
        val auth = FakeAuth().apply {
            deleteResult = Result.failure(IllegalStateException("auth delete"))
        }
        val coordinator = AccountDeletionCoordinator(account, auth)
        val outcome = coordinator.deleteAccount("ok")
        assertEquals(DeleteAccountOutcome.Closed(AccountDeletionToast.INCOMPLETE), outcome)
        assertTrue(coordinator.state.value.pending)
        assertEquals(1, auth.deleteCalls)
        assertEquals(1, account.markCalls)
        assertEquals(1, account.wipeCalls)
    }

    @Test
    fun deleteAccount_wipeFailure_neverDeletesAuth() = runTest {
        val account = FakeAccount().apply {
            wipeResult = Result.failure(IllegalStateException("quota"))
        }
        val auth = FakeAuth()
        val coordinator = AccountDeletionCoordinator(account, auth)

        assertEquals(
            DeleteAccountOutcome.Closed(AccountDeletionToast.INCOMPLETE),
            coordinator.deleteAccount("ok"),
        )
        assertTrue(coordinator.state.value.pending)
        assertEquals(0, auth.deleteCalls)
        assertEquals(0, account.localStateCleared)
    }

    @Test
    fun deleteAccount_markerFailure_neverWipesOrDeletesAuth() = runTest {
        val account = FakeAccount().apply {
            markResult = Result.failure(IllegalStateException("offline"))
        }
        val auth = FakeAuth()
        val coordinator = AccountDeletionCoordinator(account, auth)

        assertEquals(
            DeleteAccountOutcome.Closed(AccountDeletionToast.INCOMPLETE),
            coordinator.deleteAccount("ok"),
        )
        assertEquals(0, account.wipeCalls)
        assertEquals(0, auth.deleteCalls)
        assertFalse(coordinator.state.value.pending)
    }

    @Test
    fun deleteAccount_success() = runTest {
        val account = FakeAccount()
        val auth = FakeAuth()
        val coordinator = AccountDeletionCoordinator(account, auth)
        assertEquals(DeleteAccountOutcome.Success, coordinator.deleteAccount("ok"))
        assertEquals(1, auth.deleteCalls)
    }

    /**
     * Deleting an account used to be *less* thorough than signing out of it: signOut()
     * clears DataStore prefs and the Firestore offline cache, the deletion success path
     * cleared neither. The user's cached transaction history and every preference stayed
     * on the device after they asked for all of it to be removed, and the next person to
     * register there inherited the budget and reminder settings. Web has always cleared
     * both, so this was a one-sided gap.
     */
    @Test
    fun deleteAccount_success_clearsLocalState() = runTest {
        val account = FakeAccount()
        val coordinator = AccountDeletionCoordinator(account, FakeAuth())
        assertEquals(DeleteAccountOutcome.Success, coordinator.deleteAccount("ok"))
        assertEquals(1, account.localStateCleared)
        assertEquals("deletion-owner", account.clearedUid)
    }

    @Test
    fun deleteAccount_localCleanupFailure_isReportedWithoutRelabelingCloudDeletion() = runTest {
        val account = FakeAccount().apply { localClearFails = true }
        val auth = FakeAuth()
        val coordinator = AccountDeletionCoordinator(account, auth)

        assertEquals(
            DeleteAccountOutcome.Closed(AccountDeletionToast.LOCAL_DATA_REMAINS),
            coordinator.deleteAccount("ok"),
        )
        assertEquals(1, auth.deleteCalls)
        assertEquals(1, account.localStateCleared)
        assertEquals("deletion-owner", account.clearedUid)
    }

    /** A failed callable may be partial, so the local copy must stay for recovery. */
    @Test
    fun deleteAccount_failedWipe_keepsLocalState() = runTest {
        val account = FakeAccount()
        val auth = FakeAuth().apply {
            deleteResult = Result.failure(IllegalStateException("callable failed"))
        }
        val coordinator = AccountDeletionCoordinator(account, auth)
        coordinator.deleteAccount("ok")
        assertEquals(0, account.localStateCleared)
    }

    /** Auth delete failed after a successful wipe — the account still exists, so keep local state. */
    @Test
    fun deleteAccount_incomplete_keepsLocalState() = runTest {
        val account = FakeAccount()
        val auth = FakeAuth().apply {
            deleteResult = Result.failure(IllegalStateException("auth delete"))
        }
        val coordinator = AccountDeletionCoordinator(account, auth)
        coordinator.deleteAccount("ok")
        assertEquals(0, account.localStateCleared)
    }

    /**
     * Deleting the Firebase Auth user transitions authState -> null and can immediately
     * unmount SettingsScreen, cancelling the launching coroutine. Local erasure MUST still
     * execute (NonCancellable) so cached financial data and prefs are never left on disk.
     */
    @Test
    fun deleteAccount_parentCancelledAfterAuthDelete_stillClearsLocalState() = runTest {
        val account = FakeAccount()
        val auth = object : AccountDeletionAuth {
            override fun currentAccountUid(): String = "deletion-owner"
            override suspend fun reauthenticate(password: String): Result<Unit> = Result.success(Unit)
            override suspend fun deleteAccount(expectedUid: String): Result<Unit> {
                // Simulate SettingsScreen unmounting and cancelling its scope the instant
                // Firebase Auth completes deletion.
                currentCoroutineContext().cancel()
                return Result.success(Unit)
            }
        }
        val coordinator = AccountDeletionCoordinator(account, auth)
        val job = launch { coordinator.deleteAccount("ok") }
        job.join()
        assertEquals(1, account.localStateCleared)
        assertEquals("deletion-owner", account.clearedUid)
        assertFalse(coordinator.state.value.deleting)
    }
}
