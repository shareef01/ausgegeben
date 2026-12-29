package com.aus.ausgegeben.data

import java.util.concurrent.TimeUnit

/**
 * There is no server-side backup on the free plan, so the only way back from a lost account
 * or a wrong console action is a file the user exported (OPS-002). This is, per account and
 * only on this device, when that last happened.
 */
data class BackupReminder(
    val exportedAt: Long? = null,
    /** "Later" was chosen: stay quiet until then. */
    val snoozedUntil: Long = 0,
)

val BACKUP_INTERVAL_MS: Long = TimeUnit.DAYS.toMillis(30)
val BACKUP_SNOOZE_MS: Long = TimeUnit.DAYS.toMillis(7)

/**
 * A month after the last backup or, without one, after the account was created. An unknown
 * creation time counts as long ago. Same as isBackupDue in web/src/services/backupReminder.ts.
 */
fun isBackupDue(reminder: BackupReminder, accountCreatedAt: Long?, now: Long): Boolean =
    now >= reminder.snoozedUntil && now - (reminder.exportedAt ?: accountCreatedAt ?: 0L) >= BACKUP_INTERVAL_MS
