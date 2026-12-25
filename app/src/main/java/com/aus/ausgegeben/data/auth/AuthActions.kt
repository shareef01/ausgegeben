package com.aus.ausgegeben.data.auth

sealed interface SignOutResult {
    data object SignedOut : SignOutResult
    data object StorageRetained : SignOutResult
    data class AuthenticationActive(val writesPending: Boolean = false) : SignOutResult
    data object LocalCleanupFailed : SignOutResult
}

/** Narrow auth surface used by AuthViewModel (easy to fake in unit tests). */
interface AuthActions {
    suspend fun signIn(email: String, password: String): Result<Unit>
    suspend fun signUp(email: String, password: String): Result<Unit>
    suspend fun sendPasswordResetEmail(email: String): Result<Unit>
    suspend fun signOut(): SignOutResult
}
