package com.aus.ausgegeben.ui.components

import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.SheetState
import androidx.compose.material3.SheetValue
import androidx.compose.material3.rememberBottomSheetState
import androidx.compose.runtime.Composable

/**
 * State for a modal bottom sheet that opens fully expanded and has no half-open stop.
 *
 * Every sheet in the app uses this. It replaces the deprecated
 * `rememberModalBottomSheetState(skipPartiallyExpanded = true)`: with partial expansion skipped,
 * the old helper and `rememberBottomSheetState` produce the same two anchors, so behaviour is
 * unchanged.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun rememberFullSheetState(): SheetState = rememberBottomSheetState(
    initialValue = SheetValue.Hidden,
    enabledValues = setOf(SheetValue.Hidden, SheetValue.Expanded),
)
