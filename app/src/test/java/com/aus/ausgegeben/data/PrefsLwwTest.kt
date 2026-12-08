package com.aus.ausgegeben.data

import org.junit.Assert.assertEquals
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
}
