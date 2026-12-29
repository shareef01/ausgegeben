package com.aus.ausgegeben.data

import com.aus.ausgegeben.data.entity.Expense
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine

data class AnalyticsExpenseSnapshot(
    val expenses: List<Expense> = emptyList(),
    val truncated: Boolean = false,
    val provisional: Boolean = true,
)

/** Narrow expense surface used by the expense-related ViewModels (easy to fake in unit tests). */
interface ExpenseActions {
    val categoryBudgets: Flow<AppRepository.BudgetSnapshot> get() = kotlinx.coroutines.flow.flowOf(AppRepository.BudgetSnapshot(incomplete = false))
    fun getRecordExpensesInRange(start: Long, end: Long): Flow<List<Expense>> = getExpensesInRange(start, end)
    val recordExpenses: Flow<List<Expense>> get() = allExpenses
    val recordIncomplete: StateFlow<Boolean> get() = kotlinx.coroutines.flow.MutableStateFlow(false)
    val currentRecordAccountId: String? get() = null
    suspend fun deleteRecordExpense(expense: Expense, expectedUid: String): Result<Unit> = deleteExpense(expense)
    suspend fun duplicateRecordExpense(expense: Expense, expectedUid: String): Result<Unit> = duplicateExpense(expense)
    val recordAccountId: Flow<String?> get() = kotlinx.coroutines.flow.emptyFlow()
    val allExpenses: Flow<List<Expense>>
    val analyticsExpenses: Flow<AnalyticsExpenseSnapshot>
        get() = combine(allExpenses, dataTruncated) { rows, truncated ->
            AnalyticsExpenseSnapshot(rows, truncated)
        }

    /** True while a capped listener actually hit the row cap. See AppRepository.dataTruncated. */
    val dataTruncated: StateFlow<Boolean>

    fun getExpensesInRange(startMillis: Long, endMillis: Long): Flow<List<Expense>>
    suspend fun insertExpense(expense: Expense, idempotencyKey: String? = null): Result<String>
    /**
     * [onQueued] runs when this succeeds before the server has answered: the transaction is
     * then on this device only and may still be refused, so its journal entry has to stay.
     */
    suspend fun insertExpenseForAccount(
        expense: Expense,
        idempotencyKey: String,
        expectedUid: String?,
        onQueued: suspend () -> Unit = {},
    ): Result<String> = insertExpense(expense, idempotencyKey)
    /**
     * [original] is the transaction as the editor loaded it. With it, only the fields the
     * user changed are written (AUS-104, see expenseUpdatePatch); without it, the whole row.
     */
    suspend fun updateExpense(expense: Expense, original: Expense? = null): Result<Unit>
    suspend fun updateExpenseForAccount(expense: Expense, original: Expense?, expectedUid: String?): Result<Unit> =
        updateExpense(expense, original)
    /** Whether the server refuses this device's saves because its clock is too far ahead (SYNC-004). */
    suspend fun deviceClockRunsFast(): Boolean = false
    suspend fun deleteExpense(expense: Expense): Result<Unit>
    suspend fun duplicateExpense(expense: Expense): Result<Unit>
    suspend fun sumMonthExpenses(startMillis: Long, endMillis: Long, excludeExpenseId: String = ""): Double
}
