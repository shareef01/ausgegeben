package com.aus.ausgegeben.data

import androidx.test.core.app.ApplicationProvider
import com.aus.ausgegeben.data.entity.Expense
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class AllTimeHistoryPersistenceTest {

    @Test
    fun `sqlite persistence stores cursor and rows atomically with per-uid isolation`(): Unit = runBlocking {
        val store = AllTimeHistoryStore.SqliteHistoryPersistence(ApplicationProvider.getApplicationContext())
        store.clear("alice")
        store.clear("bob")

        val metaA1 = AllTimeHistoryStore.HistoryMeta(
            uid = "alice",
            recoveryGeneration = "op-1:COMPLETED",
            backfillAfterId = "exp-2",
            backfillComplete = false,
            watermarkUpdatedAt = 2000L,
        )
        val exp1 = Expense(id = "exp-1", amount = 12.5, dateMillis = 1000L, categoryId = "cat-1", note = "A")
        val exp2 = Expense(id = "exp-2", amount = 25.0, dateMillis = 2000L, categoryId = "cat-1", note = "B")
        store.savePage("alice", metaA1, listOf(exp1, exp2), emptyList())

        val bobMeta = AllTimeHistoryStore.HistoryMeta(uid = "bob", backfillComplete = true, watermarkUpdatedAt = 5000L)
        val bobExp = Expense(id = "exp-bob", amount = 99.0, dateMillis = 5000L, categoryId = "cat-1", note = "Bob")
        store.savePage("bob", bobMeta, listOf(bobExp), emptyList())

        val (loadedMeta, loadedRows) = store.load("alice")
        assertEquals(metaA1, loadedMeta)
        assertEquals(setOf("exp-1", "exp-2"), loadedRows.map { it.id }.toSet())

        // Delete exp-1 and mark backfill complete
        val metaA2 = metaA1.copy(backfillComplete = true, watermarkUpdatedAt = 3000L)
        store.savePage("alice", metaA2, emptyList(), listOf("exp-1"))
        val (loadedMeta2, loadedRows2) = store.load("alice")
        assertEquals(metaA2, loadedMeta2)
        assertEquals(listOf("exp-2"), loadedRows2.map { it.id })

        // Clearing alice does not affect bob
        assertTrue(store.clear("alice"))
        val (clearedMeta, clearedRows) = store.load("alice")
        assertNull(clearedMeta)
        assertTrue(clearedRows.isEmpty())

        val (bobLoadedMeta, bobLoadedRows) = store.load("bob")
        assertEquals(bobMeta, bobLoadedMeta)
        assertEquals(listOf("exp-bob"), bobLoadedRows.map { it.id })
        assertTrue(store.clear("bob"))
    }
}
