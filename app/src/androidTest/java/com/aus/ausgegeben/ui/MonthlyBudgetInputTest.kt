package com.aus.ausgegeben.ui

import android.content.ClipData
import android.content.ClipboardManager
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextClearance
import androidx.compose.ui.test.performTextReplacement
import androidx.test.platform.app.InstrumentationRegistry
import com.aus.ausgegeben.R
import com.aus.ausgegeben.ui.theme.AusgegebenTheme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class MonthlyBudgetInputTest {
    @get:Rule val compose = createComposeRule()

    @OptIn(ExperimentalTestApi::class)
    @Test
    fun groupedAmountsAndInvalidPastesRetainTheirValueAcrossRestoration() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val restored = StateRestorationTester(compose)
        val saved = mutableListOf<Double?>()
        restored.setContent {
            AusgegebenTheme {
                MonthlyBudgetSheet("EUR", null, onDismiss = {}, onSave = { saved += it })
            }
        }
        val field = compose.onNode(hasSetTextAction())
        val save = compose.onNodeWithText(context.getString(R.string.action_save))
        val clipboard = context.getSystemService(ClipboardManager::class.java)

        fun paste(text: String) {
            field.performClick()
            field.performTextClearance()
            compose.runOnIdle { clipboard.setPrimaryClip(ClipData.newPlainText("Synthetic amount", text)) }
            field.performSemanticsAction(SemanticsActions.PasteText)
            field.assertTextContains(text)
        }

        for (invalid in listOf("€1,234.56", "1.234,5678", "1000000000", "-12.50")) {
            paste(invalid)
            save.assertIsNotEnabled()
        }
        paste("1,234.56")
        restored.emulateSavedInstanceStateRestore()
        field.assertTextContains("1,234.56")
        save.assertIsEnabled()
        save.performScrollTo().performClick()

        field.performTextReplacement("1.234,56")
        save.assertIsEnabled()
        save.performScrollTo().performClick()
        compose.runOnIdle { assertEquals(listOf(1234.56, 1234.56), saved) }
    }
}
