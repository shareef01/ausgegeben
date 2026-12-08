package com.aus.ausgegeben.data

/** Last-write-wins for `users/{uid}/settings/preferences.updatedAt`. Equal clocks are a no-op. */
enum class PrefsLwwAction {
    APPLY_REMOTE,
    PUSH_LOCAL,
    HOLD,
}

fun prefsLwwAction(remoteUpdatedAt: Long, localUpdatedAt: Long): PrefsLwwAction = when {
    remoteUpdatedAt > localUpdatedAt -> PrefsLwwAction.APPLY_REMOTE
    localUpdatedAt > remoteUpdatedAt -> PrefsLwwAction.PUSH_LOCAL
    else -> PrefsLwwAction.HOLD
}

/**
 * The action for a cloud preferences snapshot, given whether this device's local values
 * already belong to the signed-in account.
 *
 * Local values that no account has synced yet (a fresh install, or the state left after
 * sign-out) are device defaults plus whatever the pre-sign-in onboarding touched. Those
 * edits stamp a current revision, so plain last-write-wins let a new phone's defaults beat
 * the account's real settings and push them to every device (the monthly budget was reset
 * to "not set"). Until the account's document has been applied once, the document wins.
 */
fun prefsSyncAction(remoteUpdatedAt: Long, localUpdatedAt: Long, localBoundToAccount: Boolean): PrefsLwwAction =
    if (!localBoundToAccount) PrefsLwwAction.APPLY_REMOTE else prefsLwwAction(remoteUpdatedAt, localUpdatedAt)
