package com.aus.ausgegeben.ui.theme

import androidx.compose.ui.graphics.Color

enum class ThemeMode(val storageKey: String) {
    SYSTEM("system"),
    LIGHT("light"),
    DARK("dark"),
    AMOLED("amoled"),
    MIDNIGHT("midnight"),
    OCEAN("ocean"),
    FOREST("forest"),
    SUNSET("sunset"),
    LAVENDER("lavender"),
    SOFT_LIGHT("soft_light");

    fun resolvesDark(systemDark: Boolean): Boolean = when (this) {
        SYSTEM -> systemDark
        LIGHT, LAVENDER, SOFT_LIGHT -> false
        else -> true
    }

    companion object {
        fun fromStorageKey(key: String?): ThemeMode =
            entries.find { it.storageKey == key } ?: SYSTEM
    }
}

/** Previews for the theme selection UI. */
internal fun ThemeMode.getPreviewColors(): List<Color> = when (this) {
    ThemeMode.SYSTEM -> listOf(Color(0xFF0B0D10), Color(0xFFFFFFFF))
    ThemeMode.LIGHT -> listOf(Color(0xFFFFFFFF), Color(0xFF0F172A))
    ThemeMode.DARK -> listOf(Color(0xFF12151A), Color(0xFFF8FAFC))
    ThemeMode.AMOLED -> listOf(Color(0xFF000000), Color(0xFFFFFFFF))
    ThemeMode.MIDNIGHT -> listOf(Color(0xFF070B1A), Color(0xFF8AB4FF))
    ThemeMode.OCEAN -> listOf(Color(0xFF061412), Color(0xFF56D6C9))
    ThemeMode.FOREST -> listOf(Color(0xFF040F0A), Color(0xFF22C55E))
    ThemeMode.SUNSET -> listOf(Color(0xFF190B10), Color(0xFFFF9F6E))
    ThemeMode.LAVENDER -> listOf(Color(0xFFFCFAFF), Color(0xFF6D28D9))
    ThemeMode.SOFT_LIGHT -> listOf(Color(0xFFFAF7F2), Color(0xFF73553C))
}
