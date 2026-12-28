package com.aus.ausgegeben.ui

import androidx.compose.material3.MaterialTheme
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import com.aus.ausgegeben.data.MergeSettings
import com.aus.ausgegeben.util.BackupFormat
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** FIN-002: what the restore confirmation says about the account's currency and budget. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class SettingsRestoreDialogTest {

    @get:Rule
    val compose = createComposeRule()

    private fun show(file: Pair<String, Double?>, mine: MergeSettings): SettingsBackupState {
        val (currency, budget) = file
        val backup = BackupFormat.ParsedBackup(
            schemaVersion = 3, appVersion = "test", exportedAt = "2026-10-01T00:00:00Z",
            preferences = BackupFormat.BackupPreferences(currency = currency, monthlyBudget = budget),
            categories = emptyList(), expenses = emptyList(),
        )
        val state = SettingsBackupState().apply {
            pendingRestore = backup to BackupFormat.BackupSummary(3, "test", "2026-10-01T00:00:00Z", 2, 1, currency, budget)
            pendingRestoreSettings = mine
            showRestoreConfirm = true
        }
        compose.setContent { MaterialTheme { SettingsBackupDialogs(state) } }
        return state
    }

    private fun sees(text: String) = compose.onNodeWithText(text).performScrollTo().assertExists()

    @Test
    fun anotherCurrencyAsksAndKeepsTheAccountsByDefault() {
        val state = show("USD" to 750.0, MergeSettings(true, "EUR", null))
        sees("This backup is in USD, but your account is in EUR. Amounts are not converted.")
        compose.onNodeWithContentDescription("Keep EUR").assertIsSelected()
        sees("The added amounts will be shown in EUR. Your monthly budget stays: Not set.")
        assertFalse(state.restoreUseFileSettings)

        compose.onNodeWithContentDescription("Switch to USD").performScrollTo().performClick()
        compose.waitForIdle()
        assertTrue(state.restoreUseFileSettings)
        compose.onNodeWithText("All your existing amounts will be shown in USD.", substring = true).assertExists()
    }

    @Test
    fun theSameCurrencyOnlySaysThatNothingChanges() {
        show("EUR" to 750.0, MergeSettings(true, "EUR", null))
        sees("Your currency (EUR) and monthly budget (Not set) stay as they are.")
        compose.onNodeWithContentDescription("Keep EUR").assertDoesNotExist()
        compose.onNodeWithText("Monthly budget: ", substring = true).assertDoesNotExist()
    }

    @Test
    fun anAccountWithoutTransactionsTakesTheFilesSettings() {
        show("USD" to 750.0, MergeSettings(false, "EUR", null))
        compose.onNodeWithText("Monthly budget: ", substring = true).performScrollTo().assertExists()
        compose.onNodeWithContentDescription("Keep EUR").assertDoesNotExist()
    }
}
