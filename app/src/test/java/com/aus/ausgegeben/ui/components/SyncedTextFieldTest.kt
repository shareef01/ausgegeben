package com.aus.ausgegeben.ui.components

import androidx.compose.foundation.text.BasicTextField
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performTextInput
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The bridge between a state-based text field and a String owned elsewhere must not drop
 * keystrokes when the owner's value lags behind the field, and must still take changes that
 * did not come from the field (clear buttons, password resets, normalisation).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class SyncedTextFieldTest {

    @get:Rule
    val compose = createComposeRule()

    private var ownerValue by mutableStateOf("")
    private val reported = mutableListOf<String>()

    private fun setField(onValueChange: (String) -> Unit = { reported += it }) {
        compose.setContent {
            val field = rememberSyncedTextField(ownerValue, onValueChange)
            BasicTextField(
                state = field.state,
                inputTransformation = field.inputTransformation,
                modifier = Modifier.testTag(FIELD),
            )
        }
    }

    @Test
    fun staleEchoesFromTheOwner_doNotOverwriteNewerTyping() {
        setField()
        val node = compose.onNodeWithTag(FIELD)
        node.performTextInput("R")
        node.performTextInput("e")
        node.performTextInput("n")
        assertEquals(listOf("R", "Re", "Ren"), reported)

        // The owner catches up one stale value at a time, as a lagging StateFlow would.
        ownerValue = "R"
        compose.waitForIdle()
        node.assertTextEquals("Ren")
        ownerValue = "Ren"
        compose.waitForIdle()
        node.assertTextEquals("Ren")

        node.performTextInput("t")
        ownerValue = "Rent"
        compose.waitForIdle()
        node.assertTextEquals("Rent")
    }

    @Test
    fun aChangeThatDidNotComeFromTheField_replacesItsText() {
        setField()
        val node = compose.onNodeWithTag(FIELD)
        node.performTextInput("secret")
        ownerValue = "secret"
        compose.waitForIdle()

        ownerValue = "" // e.g. the password is cleared after a failed sign-in
        compose.waitForIdle()
        node.assertTextEquals("")

        node.performTextInput("x")
        assertEquals("x", reported.last())
    }

    @Test
    fun aValueTheOwnerNormalises_isShownInTheField() {
        setField { ownerValue = it.uppercase() }
        val node = compose.onNodeWithTag(FIELD)
        node.performTextInput("ab")
        compose.waitForIdle()
        node.assertTextEquals("AB")
    }

    private companion object {
        const val FIELD = "field"
    }
}
