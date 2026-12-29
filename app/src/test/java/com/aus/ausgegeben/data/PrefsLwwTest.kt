package com.aus.ausgegeben.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Test

class PrefsLwwTest {

    @Test
    fun newerRemoteReplacesLocal() {
        assertEquals(PrefsLwwAction.APPLY_REMOTE, prefsLwwAction(20L, 10L))
    }

    @Test
    fun newerLocalPushes() {
        assertEquals(PrefsLwwAction.PUSH_LOCAL, prefsLwwAction(10L, 20L))
    }

    @Test
    fun equalClocksAreStable() {
        assertEquals(PrefsLwwAction.HOLD, prefsLwwAction(10L, 10L))
    }

    // A fresh install (or the state after sign-out) is not the account's: its onboarding
    // edits carry a current revision but must not beat the account's real settings.
    @Test
    fun unboundLocalValuesNeverWinTheFirstSync() {
        assertEquals(PrefsLwwAction.APPLY_REMOTE, prefsSyncAction(10L, 20L, localBoundToAccount = false))
        assertEquals(PrefsLwwAction.APPLY_REMOTE, prefsSyncAction(10L, 10L, localBoundToAccount = false))
    }

    @Test
    fun boundLocalValuesKeepLastWriteWins() {
        assertEquals(PrefsLwwAction.PUSH_LOCAL, prefsSyncAction(10L, 20L, localBoundToAccount = true))
        assertEquals(PrefsLwwAction.APPLY_REMOTE, prefsSyncAction(20L, 10L, localBoundToAccount = true))
        assertEquals(PrefsLwwAction.HOLD, prefsSyncAction(10L, 10L, localBoundToAccount = true))
    }

    // mergePreferences (SYNC-005): the same cases run on web (prefsSnapshotPolicy.test.ts).

    private val base = SyncedPreferences(
        currency = "EUR", locale = "en", themeMode = "light", onboardingComplete = true, dailyReminder = true,
        reminderHour = 19, reminderMinute = 0, analyticsPeriod = "this_month", monthlyBudget = 500.0, updatedAt = 1_000,
    )
    private val local = base.copy(updatedAt = 3_000)

    @Test
    fun changesToDifferentSettingsBothStay_whicheverIsNewer() {
        for (at in listOf(2_000L, 4_000L)) {
            assertEquals(
                base.copy(themeMode = "dark", monthlyBudget = 900.0, updatedAt = maxOf(3_000L, at + 1)),
                mergePreferences(base, local.copy(themeMode = "dark"), base.copy(monthlyBudget = 900.0, updatedAt = at)),
            )
        }
    }

    @Test
    fun aSettingChangedOnBothSidesGoesToTheNewerOne_andATieToTheAccount() {
        fun merged(at: Long) =
            mergePreferences(base, local.copy(monthlyBudget = null), base.copy(monthlyBudget = 900.0, updatedAt = at)).monthlyBudget
        assertEquals(null, merged(2_000))
        assertEquals(900.0, merged(3_000))
        assertEquals(900.0, merged(4_000))
    }

    @Test
    fun aReminderTimeComesFromOneSideOnly() {
        val merged = mergePreferences(base, local.copy(reminderMinute = 30), base.copy(reminderHour = 8, updatedAt = 2_000))
        assertEquals(19 to 30, merged.reminderHour to merged.reminderMinute)
    }

    @Test
    fun withNothingToAddTheAccountDocumentItselfIsReturned() {
        val remote = base.copy(currency = "USD", updatedAt = 2_000)
        assertSame(remote, mergePreferences(base, local, remote))
        assertSame(remote, mergePreferences(base, local.copy(currency = "USD"), remote))
    }

    @Test
    fun aFinishedOnboardingIsNeverTakenBack() {
        val open = base.copy(onboardingComplete = false)
        val merged = mergePreferences(open, open.copy(onboardingComplete = true), open.copy(updatedAt = 9_000))
        assertEquals(open.copy(onboardingComplete = true, updatedAt = 9_001), merged)
    }
}
