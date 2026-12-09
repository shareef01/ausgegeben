package com.aus.ausgegeben.ui.components

import androidx.compose.foundation.text.input.InputTransformation
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.foundation.text.input.setTextAndPlaceCursorAtEnd
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState

/**
 * A [TextFieldState] kept in step with a `String` owned elsewhere (a ViewModel or a `remember`ed
 * var), for the state-based text fields that replace the deprecated value/onValueChange ones.
 *
 * Pass [SyncedTextField.inputTransformation] to the field. Each user edit is reported to
 * `onValueChange` synchronously and remembered as pending.
 *
 * The owner's `value` reaches the composition later than the field's own text, sometimes several
 * keystrokes later (the Record search recomposes a filtered list on every change). So a new
 * `value` is only copied into the field when it is not one the field reported itself: a value
 * found among the pending reports is an echo, possibly a stale one, and is ignored, together with
 * every older report. Anything else (clearing a password after sign-in, the search field's clear
 * button, a value the owner normalised) came from outside and replaces the field's text.
 *
 * Copying any changed `value` back unconditionally drops keystrokes: typing "Rent" quickly ended
 * as "Rt" because the stale echo "R" overwrote "Re".
 */
class SyncedTextField internal constructor(
    val state: TextFieldState,
    val inputTransformation: InputTransformation,
)

private class SyncBookkeeping(var lastSeenValue: String) {
    /** Values reported to the owner that it has not echoed back yet, oldest first. */
    val pending = ArrayDeque<String>()
}

@Composable
fun rememberSyncedTextField(value: String, onValueChange: (String) -> Unit): SyncedTextField {
    val state = rememberTextFieldState(value)
    val latestOnValueChange by rememberUpdatedState(onValueChange)
    val books = remember { SyncBookkeeping(value) }
    val transformation = remember {
        InputTransformation {
            val proposed = asCharSequence().toString()
            if (proposed != originalText.toString()) {
                books.pending.addLast(proposed)
                latestOnValueChange(proposed)
            }
        }
    }
    // Runs after every composition, in the same frame and before the next input event, so the
    // field's text cannot move on between this check and the copy below.
    SideEffect {
        if (value == books.lastSeenValue) return@SideEffect
        books.lastSeenValue = value
        val echoed = books.pending.indexOf(value)
        if (echoed >= 0) {
            repeat(echoed + 1) { books.pending.removeFirst() }
        } else {
            books.pending.clear()
            if (state.text.toString() != value) state.setTextAndPlaceCursorAtEnd(value)
        }
    }
    return remember(state, transformation) { SyncedTextField(state, transformation) }
}
