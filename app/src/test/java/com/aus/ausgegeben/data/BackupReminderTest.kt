package com.aus.ausgegeben.data

import java.util.concurrent.TimeUnit
import org.junit.Assert.assertEquals
import org.junit.Test

class BackupReminderTest {
    private val now = 1_800_000_000_000L
    private fun daysAgo(days: Long) = now - TimeUnit.DAYS.toMillis(days)

    /** The same cases run on web (backupReminder.test.ts). */
    @Test
    fun isDueAMonthAfterTheLastBackupOrSignUp_unlessLaterWasChosen() {
        fun check(name: String, due: Boolean, exportedAt: Long?, snoozedUntil: Long, createdAt: Long?) =
            assertEquals(name, due, isBackupDue(BackupReminder(exportedAt, snoozedUntil), createdAt, now))
        check("a new account is left alone", false, null, 0, daysAgo(29))
        check("a month after sign-up", true, null, 0, daysAgo(30))
        check("an unknown sign-up date", true, null, 0, null)
        check("a recent backup", false, daysAgo(29), 0, daysAgo(400))
        check("a month after the last backup", true, daysAgo(30), 0, daysAgo(400))
        check("later was chosen", false, daysAgo(90), now + 1, daysAgo(400))
        check("later is over", true, daysAgo(90), now, daysAgo(400))
    }
}
