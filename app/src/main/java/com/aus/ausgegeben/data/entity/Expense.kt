package com.aus.ausgegeben.data.entity

import java.util.UUID

data class Expense(
    val id: String = UUID.randomUUID().toString(),
    val amount: Double,
    val dateMillis: Long,
    val categoryId: String,
    val note: String,
    /** expense | income | transfer */
    val transactionType: String = "expense",
    val deleted: Boolean = false,
    /** True while Firestore holds an unacknowledged local write for this document. */
    val hasPendingWrites: Boolean = false,
)
