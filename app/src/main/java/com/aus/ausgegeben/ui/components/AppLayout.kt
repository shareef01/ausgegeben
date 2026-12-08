package com.aus.ausgegeben.ui.components

import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.aus.ausgegeben.ui.theme.AppLayoutTokens

/**
 * Top-only window insets for `ModalBottomSheet`: keeps full-height sheets clear of the
 * status bar and display cutout while leaving bottom navigation-bar + IME insets to
 * [sheetImeAndNavBarPadding] so they are never double-counted.
 */
@Composable
fun appSheetWindowInsets(): WindowInsets = WindowInsets.statusBars

/**
 * Single inset owner for modal bottom sheets: pads for the navigation bar at rest and
 * smoothly tracks the IME when the keyboard opens, without double-counting the navigation bar.
 * Pair with `contentWindowInsets = { appSheetWindowInsets() }` on `ModalBottomSheet`.
 */
@Composable
fun Modifier.sheetImeAndNavBarPadding(): Modifier =
    windowInsetsPadding(WindowInsets.navigationBars.union(WindowInsets.ime))

@Composable
fun isWideScreen(): Boolean {
    val configuration = LocalConfiguration.current
    return configuration.screenWidthDp >= 600
}

/**
 * True for short windows such as a phone in landscape. Reads the window size, not
 * the screen, and treats a not-yet-measured window (zero) as normal height.
 */
@Composable
fun isCompactHeight(): Boolean {
    val heightPx = LocalWindowInfo.current.containerSize.height
    if (heightPx == 0) return false
    return with(LocalDensity.current) { heightPx.toDp() } < 480.dp
}

/** Bottom nav bar height (Scaffold already reserves this in content padding). */
val BottomNavBarHeight = MainBottomBarHeight + 1.dp

/** Extra space so the last list row clears the nav comfortably. */
val BottomScrollExtraPadding = 16.dp

@Composable
fun statusBarTopPadding(): Dp =
    WindowInsets.statusBars.asPaddingValues().calculateTopPadding()

@Composable
fun navigationBarBottomPadding(): Dp =
    WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()

/** Bottom padding for Bills and Settings lists. Scaffold handles nav bar inset. */
@Composable
fun tabScreenListBottomPadding(): PaddingValues =
    PaddingValues(bottom = BottomScrollExtraPadding)

/** Extra clearance for Record tab FAB floating above the nav bar.
 * Ensures the bottom-most list items are completely accessible, clickable,
 * and swipeable above the floating action button and bottom navigation. */
@Composable
fun recordListBottomPadding(): PaddingValues =
    PaddingValues(bottom = 128.dp)
