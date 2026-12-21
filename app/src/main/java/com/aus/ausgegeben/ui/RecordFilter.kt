package com.aus.ausgegeben.ui

import android.content.Context
import com.aus.ausgegeben.R
import com.aus.ausgegeben.data.entity.Expense
import com.aus.ausgegeben.util.CurrencyUtils
import java.util.Locale

enum class TransactionTypeFilter {
    ALL,
    EXPENSE,
    INCOME,
    TRANSFER;

    fun matches(expense: Expense): Boolean = when (this) {
        ALL -> true
        EXPENSE -> expense.isExpense()
        INCOME -> expense.isIncome()
        TRANSFER -> expense.isTransfer()
    }
}

fun TransactionTypeFilter.localizedLabel(context: Context): String = when (this) {
    TransactionTypeFilter.ALL -> context.getString(R.string.filter_all)
    TransactionTypeFilter.EXPENSE -> context.getString(R.string.filter_expense)
    TransactionTypeFilter.INCOME -> context.getString(R.string.filter_income)
    TransactionTypeFilter.TRANSFER -> context.getString(R.string.filter_transfer)
}

fun List<Expense>.filterByQuery(
    query: String,
    categoryNames: Map<String, String> = emptyMap()
): List<Expense> {
    val q = query.trim().lowercase(Locale.ROOT)
    if (q.isEmpty()) return this
    return filter { expense ->
        expense.note.lowercase(Locale.ROOT).contains(q) ||
            categoryNames[expense.categoryId]?.lowercase(Locale.ROOT)?.contains(q) == true
    }
}

fun List<Expense>.filterByCategory(
    categoryId: String?
): List<Expense> {
    if (categoryId.isNullOrEmpty()) return this
    return filter { it.categoryId == categoryId }
}


enum class RecordSort { DATE_DESC, DATE_ASC, AMOUNT_DESC, AMOUNT_ASC }

data class CompositeRecordFilter(
    val categoryIds: Set<String> = emptySet(),
    val minInput: String = "",
    val maxInput: String = "",
    val sort: RecordSort = RecordSort.DATE_DESC,
) {
    fun bounds(): Pair<Long?, Long?>? {
        fun parse(input: String): Long? = input.trim().takeIf { Regex("[0-9]+([.,][0-9]{1,2})?").matches(it) }
            ?.let { com.aus.ausgegeben.util.CurrencyUtils.parseAmount(it) }
            ?.takeIf { it.isFinite() && it >= 0 }?.let { com.aus.ausgegeben.util.CurrencyUtils.toMinorUnits(it) }
            ?.takeIf { it <= 9_007_199_254_740_991L }
        val min = if (minInput.isBlank()) null else parse(minInput) ?: return null
        val max = if (maxInput.isBlank()) null else parse(maxInput) ?: return null
        if (min != null && max != null && min > max) return null
        return min to max
    }
    val activeCount: Int get() = (if (categoryIds.isEmpty()) 0 else 1) +
        (if (minInput.isBlank() && maxInput.isBlank()) 0 else 1) + (if (sort == RecordSort.DATE_DESC) 0 else 1)
}

private val recordDateDesc = Comparator<Expense> { left, right ->
    val byDate = right.dateMillis.compareTo(left.dateMillis)
    if (byDate == 0) left.id.compareTo(right.id) else byDate
}
private val recordDateAsc = Comparator<Expense> { left, right ->
    val byDate = left.dateMillis.compareTo(right.dateMillis)
    if (byDate == 0) left.id.compareTo(right.id) else byDate
}
private val recordAmountDesc = Comparator<Expense> { left, right ->
    val byAmount = CurrencyUtils.toMinorUnits(right.amount).compareTo(CurrencyUtils.toMinorUnits(left.amount))
    if (byAmount == 0) recordDateDesc.compare(left, right) else byAmount
}
private val recordAmountAsc = Comparator<Expense> { left, right ->
    val byAmount = CurrencyUtils.toMinorUnits(left.amount).compareTo(CurrencyUtils.toMinorUnits(right.amount))
    if (byAmount == 0) recordDateDesc.compare(left, right) else byAmount
}

fun filterRecords(expenses: List<Expense>, query: String, type: TransactionTypeFilter,
    filter: CompositeRecordFilter, categoryNames: Map<String, String>): List<Expense> {
    val (min, max) = filter.bounds() ?: return emptyList()
    val search = query.trim().lowercase(Locale.ROOT)
    val matchingCategoryIds = if (search.isEmpty()) emptySet() else categoryNames.asSequence()
        .filter { (_, name) -> name.lowercase(Locale.ROOT).contains(search) }
        .map { (id, _) -> id }
        .toSet()
    val order = when (filter.sort) {
        RecordSort.DATE_DESC -> recordDateDesc
        RecordSort.DATE_ASC -> recordDateAsc
        RecordSort.AMOUNT_DESC -> recordAmountDesc
        RecordSort.AMOUNT_ASC -> recordAmountAsc
    }
    val boundsActive = min != null || max != null
    if (type == TransactionTypeFilter.ALL && filter.categoryIds.isEmpty() && !boundsActive && search.isEmpty()) {
        // Repository snapshots already arrive in date order in the common case. Keep
        // tie-breaking by ID and sort only when the input differs from the requested order.
        if ((1 until expenses.size).all { order.compare(expenses[it - 1], expenses[it]) <= 0 }) return expenses
    }

    val matched = ArrayList<Expense>()
    for (expense in expenses) {
        if (!type.matches(expense)) continue
        if (filter.categoryIds.isNotEmpty() && expense.categoryId !in filter.categoryIds) continue
        if (boundsActive) {
            val amount = CurrencyUtils.toMinorUnits(expense.amount)
            if ((min != null && amount < min) || (max != null && amount > max)) continue
        }
        if (search.isNotEmpty() && expense.categoryId !in matchingCategoryIds &&
            !expense.note.lowercase(Locale.ROOT).contains(search)
        ) continue
        matched += expense
    }
    matched.sortWith(order)
    return matched
}
