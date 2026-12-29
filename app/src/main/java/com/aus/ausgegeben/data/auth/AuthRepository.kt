package com.aus.ausgegeben.data.auth

import android.util.Log
import com.aus.ausgegeben.data.FirestoreClient
import com.aus.ausgegeben.data.PreferenceManager
import com.aus.ausgegeben.util.runSuspendCatching
import com.google.firebase.FirebaseTooManyRequestsException
import com.google.firebase.auth.EmailAuthProvider
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.FirebaseAuthInvalidCredentialsException
import com.google.firebase.auth.FirebaseAuthInvalidUserException
import com.google.firebase.auth.FirebaseUser
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withTimeoutOrNull
import javax.inject.Inject
import javax.inject.Singleton

/**
 * Immutable projection of the fields the UI actually reads.
 *
 * Publishing the [FirebaseUser] itself was a bug: reload() updates that instance in
 * place, so `_authUser.value = firebaseAuth.currentUser` re-assigned an identical
 * reference. StateFlow conflates by equals and FirebaseUser has no equals override,
 * so the emission was dropped — after a user confirmed their email and hit Refresh,
 * the verify banner stayed up and the seeding effect never re-ran, leaving a freshly
 * verified account with no categories until an app restart.
 *
 * As a data class, equals is value-based: a verification flip now emits, while a bare
 * token refresh (which also fires the auth state listener) still conflates away.
 */
data class AuthUser(
    val uid: String,
    val email: String?,
    val displayName: String?,
    val isEmailVerified: Boolean,
    val createdAt: Long? = null,
)

private fun FirebaseUser.toAuthUser(): AuthUser =
    AuthUser(
        uid = uid,
        email = email,
        displayName = displayName,
        isEmailVerified = isEmailVerified,
        createdAt = metadata?.creationTimestamp?.takeIf { it > 0 },
    )

/** firestore.rules refuses an `updatedAt` further ahead of the server than this. */
private const val MAX_CLOCK_LEAD_MS = 300_000L
private const val SERVER_TIME_TIMEOUT_MS = 5_000L

@Singleton
class AuthRepository @Inject constructor(
    private val firebaseAuth: FirebaseAuth,
    private val preferenceManager: PreferenceManager,
    private val firestoreClient: FirestoreClient,
) : AuthActions, AccountDeletionAuth {
    private val _authUser = MutableStateFlow(firebaseAuth.currentUser?.toAuthUser())
    val authState: StateFlow<AuthUser?> = _authUser.asStateFlow()

    init {
        firebaseAuth.addAuthStateListener { auth ->
            _authUser.value = auth.currentUser?.toAuthUser()
        }
    }

    val currentUser: FirebaseUser?
        get() = firebaseAuth.currentUser

    val currentUserId: String?
        get() = firebaseAuth.currentUser?.uid

    override suspend fun signIn(email: String, password: String): Result<Unit> = runSuspendCatching {
        firebaseAuth.signInWithEmailAndPassword(email.trim(), password).await()
    }

    override suspend fun signUp(email: String, password: String): Result<Unit> = runSuspendCatching {
        val result = firebaseAuth.createUserWithEmailAndPassword(email.trim(), password).await()
        result.user?.sendEmailVerification()?.await()
    }

    override suspend fun sendPasswordResetEmail(email: String): Result<Unit> = runSuspendCatching {
        firebaseAuth.sendPasswordResetEmail(email.trim()).await()
    }

    suspend fun sendEmailVerification(): Result<Unit> = runSuspendCatching {
        val user = firebaseAuth.currentUser ?: error("Not signed in")
        user.sendEmailVerification().await()
    }

    /**
     * Reloads the Firebase user so emailVerified reflects inbox confirmation.
     *
     * reload() refreshes profile fields but keeps the cached ID token, whose
     * email_verified claim Firestore rules read. Without the forced token
     * refresh below, every write stays denied until the token expires (~1h).
     */
    suspend fun reloadCurrentUser(): Result<Unit> = runSuspendCatching {
        val user = firebaseAuth.currentUser ?: error("Not signed in")
        user.reload().await()
        firebaseAuth.currentUser?.getIdToken(true)?.await()
        _authUser.value = firebaseAuth.currentUser?.toAuthUser()
    }

    /**
     * Whether this device's clock is further ahead than firestore.rules accept. A new ID token
     * carries the server's time, so no extra service is needed to ask for it (web parity).
     */
    suspend fun deviceClockRunsFast(now: () -> Long = System::currentTimeMillis): Boolean = runSuspendCatching {
        val token = withTimeoutOrNull(SERVER_TIME_TIMEOUT_MS) { firebaseAuth.currentUser?.getIdToken(true)?.await() }
        token != null && now() - token.issuedAtTimestamp * 1000 > MAX_CLOCK_LEAD_MS
    }.getOrDefault(false) // No server time, no claim about the clock.

    override fun currentAccountUid(): String? = firebaseAuth.currentUser?.uid

    override suspend fun signOut(): SignOutResult = firestoreClient.withExpenseWriteLock {
        val uid = currentAccountUid() ?: return@withExpenseWriteLock SignOutResult.SignedOut
        val drain = runSuspendCatching {
            withTimeoutOrNull(3_000L) {
                firestoreClient.get().waitForPendingWrites().await()
                true
            }
        }
        if (currentAccountUid() == null) return@withExpenseWriteLock SignOutResult.LocalCleanupFailed
        if (drain.isFailure || currentAccountUid() != uid) {
            return@withExpenseWriteLock SignOutResult.AuthenticationActive()
        }
        if (drain.getOrNull() != true) {
            return@withExpenseWriteLock SignOutResult.AuthenticationActive(writesPending = true)
        }
        val ended = runSuspendCatching {
            preferenceManager.archiveExpenseJournal(uid)
            check(currentAccountUid() == uid) { "AUTH_ACCOUNT_CHANGED" }
            firebaseAuth.signOut()
        }
        if (ended.isFailure) {
            Log.w(TAG, "Could not finish sign-out", ended.exceptionOrNull())
            val current = currentAccountUid()
            if (current == uid) {
                runSuspendCatching { preferenceManager.restoreExpenseJournal(uid) }
                    .onFailure { Log.w(TAG, "Could not restore the journal after sign-out failed", it) }
            }
            return@withExpenseWriteLock if (current == null) SignOutResult.LocalCleanupFailed
            else SignOutResult.AuthenticationActive()
        }
        kotlinx.coroutines.withContext(kotlinx.coroutines.NonCancellable) {
            val cleanup = runSuspendCatching { preferenceManager.clearAccountLocalState(retainJournal = true) }
            if (cleanup.isSuccess) SignOutResult.StorageRetained else {
                Log.w(TAG, "Local sign-out cleanup failed", cleanup.exceptionOrNull())
                SignOutResult.LocalCleanupFailed
            }
        }
    }

    /**
     * Confirms the password against Firebase, refreshing the session in the process.
     *
     * Callers MUST do this before wiping Firestore data. FirebaseUser.delete() fails with
     * FirebaseAuthRecentLoginRequiredException once the sign-in is more than roughly 5
     * minutes old — the common case, not an edge case — and the wipe is irreversible, so
     * discovering staleness afterwards destroyed the user's history and left the account
     * alive. Reauthenticating up front removes that failure mode and doubles as a
     * confirmation gate on an irreversible action.
     *
     * Fails with [WRONG_PASSWORD] or [TOO_MANY_ATTEMPTS] so callers can tell a bad password
     * (retry in place) from a lockout (give up).
     */
    override suspend fun reauthenticate(password: String): Result<Unit> = runSuspendCatching {
        val user = firebaseAuth.currentUser ?: error("Not signed in")
        val email = user.email ?: error("Not signed in")
        try {
            user.reauthenticate(EmailAuthProvider.getCredential(email, password)).await()
            // Firestore rules validate auth_time before accepting the deletion marker.
            user.getIdToken(true).await()
        } catch (e: FirebaseAuthInvalidCredentialsException) {
            throw IllegalStateException(WRONG_PASSWORD, e)
        } catch (e: FirebaseTooManyRequestsException) {
            throw IllegalStateException(TOO_MANY_ATTEMPTS, e)
        }
    }

    /** Delete Auth only after the coordinator has verified the Firestore wipe. */
    override suspend fun deleteAccount(expectedUid: String): Result<Unit> = runSuspendCatching {
        val user = firebaseAuth.currentUser ?: error("Not signed in")
        check(user.uid == expectedUid) { "AUTH_ACCOUNT_CHANGED" }
        try {
            user.delete().await()
        } catch (deleteError: Exception) {
            // The server can delete the identity while the success response is lost.
            // Prove that state before classifying the terminal stage as incomplete.
            try {
                user.reload().await()
                throw deleteError
            } catch (_: FirebaseAuthInvalidUserException) {
                // The identity is gone; local erasure may proceed.
            }
        }
    }

    companion object {
        private const val TAG = "AuthRepository"
        const val WRONG_PASSWORD = "WRONG_PASSWORD"
        const val TOO_MANY_ATTEMPTS = "TOO_MANY_ATTEMPTS"
    }
}
