package com.aus.ausgegeben.ui

import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.test.platform.app.InstrumentationRegistry
import com.aus.ausgegeben.R
import com.aus.ausgegeben.data.entity.Expense
import com.aus.ausgegeben.data.entity.RecurringTemplate
import com.aus.ausgegeben.ui.theme.AusgegebenTheme
import com.aus.ausgegeben.util.CurrencyUtils
import java.time.LocalDate
import java.time.ZoneId
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class OverduePaceCardTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun keepsOverdueEstimateUntilTheOccurrenceIsRecorded() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val zone = ZoneId.systemDefault()
        fun at(day: Int) = LocalDate.of(2026, 12, day).atTime(12, 0).atZone(zone).toInstant().toEpochMilli()
        val bill = RecurringTemplate(
            "a4d822ce-1392-4c8f-a12a-dd131ca20970", 40.0, "cat-rent", "", "expense", "monthly",
            1, "2026-12-15", null, zone.id, true, 0, "2026-12-15", at(14), at(14),
        )
        val expense = Expense("bill", 40.0, at(15), "cat-rent", "", "expense")
        val day = mutableStateOf(14)
        val recorded = mutableStateOf(false)
        fun state(day: Int, recorded: Boolean) = buildInsightsState(
            "EUR", emptyList(), if (recorded) listOf(expense) else emptyList(),
            "month:2026-12", truncated = false, nowMillis = at(day),
            recurringTemplates = listOf(if (recorded) bill.copy(nextIndex = 1, nextDate = "2027-01-15") else bill),
        )
        compose.setContent {
            AusgegebenTheme {
                SpendingPaceCard(checkNotNull(state(day.value, recorded.value).pace), "EUR")
            }
        }

        val amount = CurrencyUtils.formatAmount(40.0, "EUR")
        val overdue = context.getString(R.string.insights_pace_overdue_note, amount)
        compose.onNodeWithText(amount).assertIsDisplayed()
        compose.onNodeWithText(overdue).assertDoesNotExist()
        for (nextDay in listOf(15, 16)) {
            compose.runOnIdle { day.value = nextDay }
            compose.onNodeWithText(amount).assertIsDisplayed()
            assertEquals(0.0, state(nextDay, false).totalExpenses, 0.0)
        }
        compose.onNodeWithText(overdue).assertIsDisplayed()
        compose.runOnIdle { recorded.value = true }
        compose.onNodeWithText(overdue).assertDoesNotExist()
        compose.onNodeWithText(amount).assertIsDisplayed()
        assertEquals(40.0, state(16, true).totalExpenses, 0.0)
    }
}
