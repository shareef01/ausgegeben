package com.aus.ausgegeben.ui.components

import androidx.compose.material3.MaterialTheme
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class BackupReminderBannerTest {
    @get:Rule
    val compose = createComposeRule()
    private val clicks = mutableListOf<String>()

    private fun show(exportedAt: Long?, busy: Boolean = false) = compose.setContent {
        MaterialTheme { BackupReminderBanner(exportedAt, busy, { clicks += "export" }, { clicks += "later" }) }
    }

    @Test
    fun namesTheLastBackup_andOffersBothChoices() {
        show(exportedAt = 1_700_000_000_000L)
        compose.onNodeWithText("Last backup from this device: Nov 14, 2023.", substring = true).assertIsDisplayed()
        compose.onNodeWithText("Export backup").performClick()
        compose.onNodeWithText("Later").performClick()
        assertEquals(listOf("export", "later"), clicks)
    }

    @Test
    fun withoutABackupThereIsNoDate_andAnExportCannotBeStartedTwice() {
        show(exportedAt = null, busy = true)
        compose.onNodeWithText("Last backup", substring = true).assertDoesNotExist()
        compose.onNodeWithText("Export backup").assertIsNotEnabled()
    }
}
