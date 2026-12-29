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

/**
 * Settings after this device's changes meet the account's document (SYNC-005).
 *
 * [base] is the document as this device last saw it. A setting only one side has changed since
 * then keeps that change; if both changed it, the newer side wins. Sending the whole document
 * instead let an offline theme change put an old budget or currency back.
 *
 * Returns [remote] itself when this device has nothing to add. Same as mergePreferences in
 * web/src/services/prefsSnapshotPolicy.ts.
 */
fun mergePreferences(base: SyncedPreferences, local: SyncedPreferences, remote: SyncedPreferences): SyncedPreferences {
    fun <T> pick(field: (SyncedPreferences) -> T): T {
        val changedHere = field(local) != field(base)
        val changedThere = field(remote) != field(base)
        return if (changedHere && (!changedThere || local.updatedAt > remote.updatedAt)) field(local) else field(remote)
    }
    // Hour and minute are set in one step; half of each device's time would make a third.
    val reminder = pick { it.reminderHour to it.reminderMinute }
    val merged = remote.copy(
        currency = pick { it.currency },
        locale = pick { it.locale },
        themeMode = pick { it.themeMode },
        // One-way, matching applySyncedPreferences.
        onboardingComplete = remote.onboardingComplete || local.onboardingComplete,
        dailyReminder = pick { it.dailyReminder },
        reminderHour = reminder.first,
        reminderMinute = reminder.second,
        analyticsPeriod = pick { it.analyticsPeriod },
        monthlyBudget = pick { it.monthlyBudget },
    )
    return if (merged == remote) remote else merged.copy(updatedAt = maxOf(local.updatedAt, remote.updatedAt + 1))
}

/**
 * [base] after writes whose outcome this device never learned, because the connection, the
 * session or the app ended first. Where the account holds a value sent from here, that write
 * arrived: later changes are measured against it. Otherwise switching the setting back would
 * look like no change and be lost. Same as settleBase on web.
 */
fun settleBase(base: SyncedPreferences, sent: List<SyncedPreferences>, remote: SyncedPreferences): SyncedPreferences {
    fun <T> settled(field: (SyncedPreferences) -> T): T =
        if (sent.any { field(it) == field(remote) }) field(remote) else field(base)
    val reminder = settled { it.reminderHour to it.reminderMinute }
    return base.copy(
        currency = settled { it.currency },
        locale = settled { it.locale },
        themeMode = settled { it.themeMode },
        dailyReminder = settled { it.dailyReminder },
        reminderHour = reminder.first,
        reminderMinute = reminder.second,
        analyticsPeriod = settled { it.analyticsPeriod },
        monthlyBudget = settled { it.monthlyBudget },
    )
}
