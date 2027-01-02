package com.aus.ausgegeben.ui

import android.app.Application
import androidx.lifecycle.SavedStateHandle
import androidx.test.core.app.ApplicationProvider
import com.aus.ausgegeben.R
import com.google.firebase.firestore.FirebaseFirestoreException
import com.aus.ausgegeben.data.CategoryActions
import com.aus.ausgegeben.data.ExpenseActions
import com.aus.ausgegeben.data.ExpenseChange
import com.aus.ausgegeben.data.PendingExpenseJournal
import com.aus.ausgegeben.data.PendingExpenseOperation
import com.aus.ausgegeben.data.TransactionPreferences
import com.aus.ausgegeben.data.entity.Category
import com.aus.ausgegeben.data.entity.Expense
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.util.UUID

/**
 * Covers saveExpense's validation and success/failure paths — the same class of bug
 * (wrong data reaching Firestore, or a failure silently not surfacing) this project has
 * hit repeatedly, and previously untestable since AddExpenseViewModel depended on the
 * concrete AppRepository with no seam to fake it through.
 */
@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
class AddExpenseViewModelTest {

    private val dispatcher = StandardTestDispatcher()
    private lateinit var fakeCategories: FakeCategoryActions
    private lateinit var fakeExpenses: FakeExpenseActions
    private lateinit var fakePreferences: FakeTransactionPreferences
    private lateinit var viewModel: AddExpenseViewModel

    private val expenseCategory =
        Category(id = "c1", name = "Groceries", iconName = "cart", colorInt = 1, transactionType = "expense")
    private val incomeCategory =
        Category(id = "c2", name = "Salary", iconName = "cash", colorInt = 2, transactionType = "income")

    // Amount entry follows the app language (U-2); these tests type and expect German
    // decimal commas, so pin it rather than depend on the machine running them.
    private val defaultLocale = java.util.Locale.getDefault()

    @Before
    fun setUp() {
        java.util.Locale.setDefault(java.util.Locale.GERMANY)
        Dispatchers.setMain(dispatcher)
        fakeCategories = FakeCategoryActions(listOf(expenseCategory, incomeCategory))
        fakeExpenses = FakeExpenseActions()
        fakePreferences = FakeTransactionPreferences()
        val app = ApplicationProvider.getApplicationContext<Application>()
        viewModel = AddExpenseViewModel(app, fakeCategories, fakeExpenses, fakePreferences)
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
        java.util.Locale.setDefault(defaultLocale)
    }

    @Test
    fun saveExpense_noCategorySelected_reportsErrorWithoutWriting() {
        viewModel.onAmountChange("12,50")
        var error: String? = null
        viewModel.saveExpense(TransactionType.EXPENSE, onSuccess = {}, onError = { error = it })

        assertEquals(appString(R.string.error_select_category), error)
        assertFalse(fakeExpenses.insertCalled)
    }

    @Test
    fun saveExpense_categoryTypeMismatch_reportsErrorWithoutWriting() {
        viewModel.onCategorySelect(incomeCategory)
        viewModel.onAmountChange("12,50")
        var error: String? = null
        viewModel.saveExpense(TransactionType.EXPENSE, onSuccess = {}, onError = { error = it })

        assertTrue(error.orEmpty().isNotEmpty())
        assertFalse(fakeExpenses.insertCalled)
    }

    @Test
    fun saveExpense_zeroAmount_reportsErrorWithoutWriting() = runTest(dispatcher) {
        viewModel.onCategorySelect(expenseCategory)
        viewModel.onAmountChange("0")
        var error: String? = null
        viewModel.saveExpense(TransactionType.EXPENSE, onSuccess = {}, onError = { error = it })
        advanceUntilIdle()

        assertEquals(appString(R.string.error_amount_required), error)
        assertFalse(fakeExpenses.insertCalled)
    }

    @Test
    fun saveExpense_insertsNewExpenseAndResetsForm() = runTest(dispatcher) {
        viewModel.onCategorySelect(expenseCategory)
        viewModel.onAmountChange("12,50")
        viewModel.onNoteChange("coffee")
        var succeeded = false
        viewModel.saveExpense(TransactionType.EXPENSE, onSuccess = { succeeded = true }, onError = { })
        advanceUntilIdle()

        assertTrue(succeeded)
        assertTrue(fakeExpenses.insertCalled)
        assertFalse(fakeExpenses.updateCalled)
        assertEquals(12.5, fakeExpenses.lastInserted?.amount)
        assertEquals("c1", fakeExpenses.lastInserted?.categoryId)
        // resetForm cleared the selection back out
        assertNull(viewModel.selectedCategory.value)
        assertEquals("0", viewModel.amount.value)
    }

    @Test
    fun saveExpense_editingExisting_updatesInsteadOfInserting() = runTest(dispatcher) {
        val existing = Expense(id = "e1", amount = 5.0, dateMillis = 1L, categoryId = "c1", note = "old")
        viewModel.loadForEdit(existing, listOf(expenseCategory))
        advanceUntilIdle()
        viewModel.onAmountChange("9,99")

        var succeeded = false
        viewModel.saveExpense(TransactionType.EXPENSE, onSuccess = { succeeded = true }, onError = { })
        advanceUntilIdle()

        assertTrue(succeeded)
        assertTrue(fakeExpenses.updateCalled)
        assertFalse(fakeExpenses.insertCalled)
        assertEquals("e1", fakeExpenses.lastUpdated?.id)
        assertEquals(9.99, fakeExpenses.lastUpdated?.amount)
        // AUS-104: the loaded transaction goes along, so only changed fields are written.
        assertEquals(existing, fakeExpenses.lastUpdateOriginal)
    }

    @Test
    fun resetForm_dropsTheLoadedOriginal_soANewEditCannotDiffAgainstIt() = runTest(dispatcher) {
        val first = Expense(id = "e1", amount = 5.0, dateMillis = 1L, categoryId = "c1", note = "first")
        val second = Expense(id = "e2", amount = 7.0, dateMillis = 2L, categoryId = "c1", note = "second")
        viewModel.loadForEdit(first, listOf(expenseCategory))
        advanceUntilIdle()
        viewModel.resetForm()
        viewModel.loadForEdit(second, listOf(expenseCategory))
        advanceUntilIdle()
        viewModel.onAmountChange("8")
        viewModel.saveExpense(TransactionType.EXPENSE, onSuccess = { }, onError = { })
        advanceUntilIdle()

        assertEquals(second, fakeExpenses.lastUpdateOriginal)
    }

    @Test
    fun saveExpense_repositoryFailure_reportsErrorAndKeepsForm() = runTest(dispatcher) {
        fakeExpenses.insertResult = Result.failure(RuntimeException("PERMISSION_DENIED"))
        viewModel.onCategorySelect(expenseCategory)
        viewModel.onAmountChange("12,50")

        var error: String? = null
        var succeeded = false
        viewModel.saveExpense(TransactionType.EXPENSE, onSuccess = { succeeded = true }, onError = { error = it })
        advanceUntilIdle()

        assertFalse(succeeded)
        assertEquals(appString(R.string.auth_error_generic), error)
        // Form must not be silently cleared on a failed save.
        assertEquals(expenseCategory, viewModel.selectedCategory.value)
    }

    /** SYNC-004: the rules give no reason, so the form names the causes it can tell. */
    @Test
    fun saveExpense_refused_namesAFastClockOrARunningRestore() = runTest(dispatcher) {
        val refused = FirebaseFirestoreException("refused", FirebaseFirestoreException.Code.PERMISSION_DENIED)
        suspend fun messageFor(failure: Throwable, clockFast: Boolean): String? {
            fakeExpenses.insertResult = Result.failure(failure)
            fakeExpenses.clockRunsFast = clockFast
            viewModel.onAmountChange("10")
            viewModel.onCategorySelect(expenseCategory)
            var error: String? = null
            viewModel.saveExpense(TransactionType.EXPENSE, onSuccess = {}, onError = { error = it })
            advanceUntilIdle()
            return error
        }
        assertEquals(appString(R.string.error_clock_fast), messageFor(refused, clockFast = true))
        assertEquals(appString(R.string.auth_error_generic), messageFor(refused, clockFast = false))
        assertEquals(appString(R.string.auth_error_generic), messageFor(IllegalStateException("other"), clockFast = true))
        assertEquals(
            appString(R.string.error_restore_running),
            messageFor(IllegalStateException("ACCOUNT_RESTORE_IN_PROGRESS"), clockFast = true),
        )
        assertFalse(viewModel.isSaving.value)
    }

    @Test
    fun queuedEditorSaveRefusesAnAccountSwitchBeforeTheCoroutineRuns() = runTest(dispatcher) {
        fakeExpenses.accountId = "user-a"
        viewModel.bindOwner("user-a")
        viewModel.onCategorySelect(expenseCategory)
        viewModel.onAmountChange("12,50")
        viewModel.onNoteChange("account A only")
        var saved = false
        viewModel.saveExpense(TransactionType.EXPENSE, { saved = true }, {}, currentUid = "user-a")
        fakeExpenses.accountId = "user-b"
        advanceUntilIdle()

        assertFalse(saved)
        assertFalse(fakeExpenses.insertCalled)
        assertTrue(fakePreferences.pendingOperationIds.isEmpty())
    }

    @Test
    fun replacementFormCanSaveWhileOldWriteIsSuspendedAndOldCleanupCannotUnlockIt() = runTest(dispatcher) {
        val oldWrite = CompletableDeferred<Result<String>>()
        val newWrite = CompletableDeferred<Result<String>>()
        fakeExpenses.insertGate = oldWrite
        fakeExpenses.accountId = "user-a"
        viewModel.bindOwner("user-a")
        viewModel.onCategorySelect(expenseCategory)
        viewModel.onAmountChange("12,50")
        var oldCallbacks = 0
        viewModel.saveExpense(TransactionType.EXPENSE, { oldCallbacks++ }, { oldCallbacks++ }, currentUid = "user-a")
        runCurrent()
        assertTrue(viewModel.isSaving.value)

        fakeExpenses.accountId = "user-b"
        viewModel.bindOwner("user-b")
        fakeExpenses.insertGate = newWrite
        viewModel.onCategorySelect(expenseCategory)
        viewModel.onAmountChange("23,50")
        var newSaves = 0
        viewModel.saveExpense(TransactionType.EXPENSE, { newSaves++ }, { error(it) }, currentUid = "user-b")
        runCurrent()
        assertEquals(2, fakeExpenses.idempotencyKeys.size)
        oldWrite.complete(Result.success("old"))
        runCurrent()
        assertEquals(0, oldCallbacks)
        assertTrue(viewModel.isSaving.value)
        assertEquals("23,50", viewModel.amount.value)
        newWrite.complete(Result.success("new"))
        advanceUntilIdle()
        assertEquals(1, newSaves)
        assertFalse(viewModel.isSaving.value)
    }

    @Test
    fun openingEditInvalidatesAnOldSubmissionCallback() = runTest(dispatcher) {
        val oldWrite = CompletableDeferred<Result<String>>()
        fakeExpenses.insertGate = oldWrite
        viewModel.onCategorySelect(expenseCategory)
        viewModel.onAmountChange("12,50")
        var oldCallbacks = 0
        viewModel.saveExpense(TransactionType.EXPENSE, { oldCallbacks++ }, { oldCallbacks++ })
        runCurrent()
        viewModel.loadForEdit(
            Expense(id = "later-edit", amount = 5.0, dateMillis = 1_767_222_000_000L,
                categoryId = expenseCategory.id, note = "keep this edit"),
            listOf(expenseCategory),
        )
        runCurrent()
        oldWrite.complete(Result.success("old"))
        advanceUntilIdle()
        assertEquals("later-edit", viewModel.editingExpenseId.value)
        assertEquals("keep this edit", viewModel.note.value)
        assertEquals(0, oldCallbacks)
    }

    // ---- SYNC-001: a queued transaction may still be refused ------------------------

    private suspend fun refusedLunch(): PendingExpenseOperation {
        val id = fakePreferences.beginExpenseSubmission(
            "user-a",
            Expense(id = "", amount = 12.5, dateMillis = 1_700_000_000_000L, categoryId = "gone", note = "lunch"),
        )
        fakePreferences.refuse(id)
        return fakePreferences.journal.single()
    }

    @Test
    fun aSaveThatIsOnlyQueuedKeepsItsJournalEntryAndContent() = runTest(dispatcher) {
        fakeExpenses.queues = true
        viewModel.onCategorySelect(expenseCategory)
        viewModel.onAmountChange("12,50")
        viewModel.onNoteChange("lunch")
        var saved = false
        viewModel.saveExpense(TransactionType.EXPENSE, { saved = true }, {})
        advanceUntilIdle()

        assertTrue(saved)
        val entry = fakePreferences.journal.single()
        assertEquals(fakeExpenses.idempotencyKeys.single(), entry.operationId)
        assertEquals(12.5, entry.content!!.amount, 0.0)
        assertEquals("lunch", entry.content.note)
        assertFalse(entry.refused)
    }

    @Test
    fun aSaveThatFailsInFrontOfTheUserLeavesNoContentBehind() = runTest(dispatcher) {
        fakeExpenses.insertResult = Result.failure(IllegalStateException("refused"))
        viewModel.onCategorySelect(expenseCategory)
        viewModel.onAmountChange("12,50")
        viewModel.saveExpense(TransactionType.EXPENSE, {}, {})
        advanceUntilIdle()
        assertNull(fakePreferences.journal.single().content)
    }

    @Test
    fun retryingARefusedTransactionNeedsACategoryAndKeepsItsIdentityWhenCorrected() = runTest(dispatcher) {
        fakeExpenses.accountId = "user-a"
        val refused = refusedLunch()
        val handle = SavedStateHandle()
        val first = newViewModel(handle)
        first.bindOwner("user-a")
        first.loadRefused(refused, listOf(expenseCategory), "user-a")
        assertEquals("12,50", first.amount.value.replace('.', ','))
        assertEquals("lunch", first.note.value)
        assertEquals(1_700_000_000_000L, first.dateMillis.value)
        assertNull("a deleted category must not be replaced silently", first.selectedCategory.value)

        // The process dies while the form is open; the restored form is still that retry.
        val restored = newViewModel(SavedStateHandle(handle.keys().associateWith { handle.get<Any>(it) }))
        restored.bindOwner("user-a")
        restored.onCategorySelect(expenseCategory)
        restored.onAmountChange("13,00")

        fakeExpenses.insertResult = Result.failure(IllegalStateException("refused again"))
        restored.saveExpense(TransactionType.EXPENSE, {}, {}, currentUid = "user-a")
        advanceUntilIdle()
        assertEquals("a failed retry stays listed", listOf(refused), fakePreferences.journal)

        fakeExpenses.insertResult = Result.success("one-row")
        restored.saveExpense(TransactionType.EXPENSE, {}, {}, currentUid = "user-a")
        advanceUntilIdle()
        assertEquals(List(2) { refused.operationId }, fakeExpenses.idempotencyKeys)
        assertEquals(13.0, fakeExpenses.lastInserted!!.amount, 0.0)
        assertTrue(fakePreferences.journal.isEmpty())
    }

    @Test
    fun aRetryThatIsQueuedAgainWaitsWithTheCorrectedValues() = runTest(dispatcher) {
        fakeExpenses.accountId = "user-a"
        fakeExpenses.queues = true
        val refused = refusedLunch()
        viewModel.bindOwner("user-a")
        viewModel.loadRefused(refused, listOf(expenseCategory), "user-a")
        viewModel.onCategorySelect(expenseCategory)
        viewModel.saveExpense(TransactionType.EXPENSE, {}, {}, currentUid = "user-a")
        advanceUntilIdle()
        val entry = fakePreferences.journal.single()
        assertEquals(refused.operationId, entry.operationId)
        assertFalse(entry.refused)
        assertEquals(expenseCategory.id, entry.content!!.categoryId)
    }

    @Test
    fun retryingARefusedEditLaysOnlyItsFieldsOverTheStoredTransaction() = runTest(dispatcher) {
        fakeExpenses.accountId = "user-a"
        val edit = refusedLunch().copy(change = ExpenseChange("row", fields = setOf("note")))
        // Meanwhile the amount and the category changed on another device.
        val stored = Expense("row", 50.0, 1_700_000_000_000L, expenseCategory.id, "before")
        val handle = SavedStateHandle()
        val first = newViewModel(handle)
        first.bindOwner("user-a")
        first.loadRefused(edit, listOf(expenseCategory), "user-a", stored)
        assertEquals("50,00", first.amount.value.replace('.', ','))
        assertEquals("lunch", first.note.value)
        assertEquals(expenseCategory, first.selectedCategory.value)

        val restored = newViewModel(SavedStateHandle(handle.keys().associateWith { handle.get<Any>(it) }))
        restored.bindOwner("user-a")
        restored.onCategorySelect(expenseCategory)
        fakeExpenses.updateResult = Result.failure(IllegalStateException("refused again"))
        restored.saveExpense(TransactionType.EXPENSE, {}, {}, currentUid = "user-a")
        advanceUntilIdle()
        assertEquals("a failed retry stays listed", 1, fakePreferences.journal.size)

        fakeExpenses.updateResult = Result.success(Unit)
        restored.saveExpense(TransactionType.EXPENSE, {}, {}, currentUid = "user-a")
        advanceUntilIdle()
        assertEquals(stored.copy(note = "lunch"), fakeExpenses.lastUpdated)
        assertEquals(stored, fakeExpenses.lastUpdateOriginal)
        assertTrue("an edit never becomes a new transaction", fakeExpenses.idempotencyKeys.isEmpty())
        assertTrue(fakePreferences.journal.isEmpty())
    }

    @Test
    fun aNewTransactionAfterARetryGetsItsOwnIdentity() = runTest(dispatcher) {
        val refused = refusedLunch()
        viewModel.loadRefused(refused, listOf(expenseCategory), null)
        viewModel.resetForm()
        viewModel.onCategorySelect(expenseCategory)
        viewModel.onAmountChange("12,50")
        viewModel.saveExpense(TransactionType.EXPENSE, {}, {})
        advanceUntilIdle()
        assertFalse(fakeExpenses.idempotencyKeys.single() == refused.operationId)
        assertEquals(listOf(refused), fakePreferences.journal)
    }

    @Test
    fun restoredUnchangedDraftRetriesTheSameInterruptedSubmission() = runTest(dispatcher) {
        fakeExpenses.accountId = "user-a"
        fakeExpenses.insertResult = Result.failure(IllegalStateException("response lost"))
        val handle = SavedStateHandle()
        val first = newViewModel(handle)
        first.bindOwner("user-a")
        first.onCategorySelect(expenseCategory)
        first.onAmountChange("12,50")
        first.onNoteChange("synthetic draft")
        first.saveExpense(TransactionType.EXPENSE, {}, {}, currentUid = "user-a")
        advanceUntilIdle()

        fakeCategories.setCategories(emptyList())
        val restored = newViewModel(SavedStateHandle(handle.keys().associateWith { handle.get<Any>(it) }))
        restored.bindOwner("user-a")
        advanceUntilIdle()
        assertNull(restored.selectedCategory.value)
        restored.saveExpense(TransactionType.EXPENSE, {}, {}, currentUid = "user-a")
        advanceUntilIdle()
        assertEquals(1, fakeExpenses.idempotencyKeys.size)

        fakeCategories.setCategories(listOf(expenseCategory, incomeCategory))
        advanceUntilIdle()
        assertEquals(expenseCategory, restored.selectedCategory.value)
        fakeExpenses.insertResult = Result.success("one-row")
        restored.saveExpense(TransactionType.EXPENSE, {}, {}, currentUid = "user-a")
        advanceUntilIdle()

        assertEquals(2, fakeExpenses.idempotencyKeys.size)
        assertEquals(fakeExpenses.idempotencyKeys[0], fakeExpenses.idempotencyKeys[1])
        assertTrue(fakePreferences.pendingOperationIds.isEmpty())
    }

    /**
     * DATA-1 regression: identity must be the submission *attempt*, never the expense's
     * field values. The previous design recovered a durable key by matching content,
     * which meant a second, entirely legitimate transaction — entered after an app
     * restart, with the same amount/category/note/type as an earlier one that never
     * confirmed its outcome — silently collapsed into the first: the user's Save
     * reported success, but the second transaction was never written. Every explicit
     * Save must mint its own operation id, even given byte-identical fields, so this
     * class of bug cannot recur.
     */
    @Test
    fun saveExpense_retryAfterAmbiguousFailure_mintsFreshOperationId() = runTest(dispatcher) {
        fakeExpenses.insertResult = Result.failure(RuntimeException("response lost"))
        viewModel.onCategorySelect(expenseCategory)
        viewModel.onAmountChange("12,50")
        viewModel.onNoteChange("coffee")
        viewModel.saveExpense(TransactionType.EXPENSE, onSuccess = {}, onError = {})
        advanceUntilIdle()
        val firstKey = fakeExpenses.idempotencyKeys.single()

        // New ViewModel models process/UI recreation (e.g. the app was killed and
        // relaunched). The user retypes the same values and taps Save again — an
        // explicit new action, indistinguishable at this layer from a coincidentally
        // identical second transaction, so it must never reuse the first attempt's id.
        viewModel = AddExpenseViewModel(
            ApplicationProvider.getApplicationContext(),
            fakeCategories,
            fakeExpenses,
            fakePreferences,
        )
        fakeExpenses.insertResult = Result.success("new-id")
        viewModel.onCategorySelect(expenseCategory)
        viewModel.onAmountChange("12,50")
        viewModel.onNoteChange("coffee")
        viewModel.saveExpense(TransactionType.EXPENSE, onSuccess = {}, onError = {})
        advanceUntilIdle()

        assertFalse(firstKey.isNullOrBlank())
        assertEquals(2, fakeExpenses.idempotencyKeys.size)
        assertFalse(fakeExpenses.idempotencyKeys[0] == fakeExpenses.idempotencyKeys[1])
        // The first attempt's outcome was ambiguous (its write may or may not have
        // reached the server) and it was never completed, so its entry correctly
        // remains for reconciliation to resolve later — it must NOT have been reused
        // or silently discarded by the second, successful save.
        assertEquals(listOf(firstKey), fakePreferences.pendingOperationIds)
    }

    /**
     * A genuine retry of the *same* attempt — the caller still holds the operation id
     * from the failed call and reuses it directly, without going through
     * beginExpenseSubmission again — must not be treated as a new submission. This is
     * how the app (and ExpenseActions' own transactional create-if-absent guard) already
     * guarantee at most one document per id; this test documents that contract at the
     * ViewModel/journal seam.
     */
    @Test
    fun beginExpenseSubmission_calledOnceThenReused_doesNotMintASecondId() = runTest(dispatcher) {
        val operationId = fakePreferences.beginExpenseSubmission()
        val reused = operationId // the caller simply keeps the value; nothing to re-derive

        assertEquals(operationId, reused)
        assertEquals(listOf(operationId), fakePreferences.pendingOperationIds)
    }

    // DATA-2: beginning a second submission while the first is unresolved must never
    // overwrite the first's bookkeeping, and completing the second must leave the
    // first pending for reconciliation. The old single-slot production journal lost A
    // the moment B began; the old fake (a plain list) masked that at this seam.
    @Test
    fun journal_aPending_bBeginsAndCompletes_aStaysPendingForReconciliation() = runTest(dispatcher) {
        val a = fakePreferences.beginExpenseSubmission()
        val b = fakePreferences.beginExpenseSubmission()
        assertNotEquals(a, b)

        fakePreferences.completeExpenseSubmission(b)

        assertEquals("A's bookkeeping must survive B's completion", listOf(a), fakePreferences.pendingOperationIds)
    }

    @Test
    fun journal_reconciliation_resolvesEachOperationIndependently() = runTest(dispatcher) {
        val a = fakePreferences.beginExpenseSubmission()
        val b = fakePreferences.beginExpenseSubmission()

        // Only A's write landed remotely (B may still be in flight).
        val checked = mutableListOf<String>()
        fakePreferences.reconcilePendingExpenseSubmissions { operationId ->
            checked += operationId
            operationId == a
        }

        assertEquals("each unresolved operation is checked independently", setOf(a, b), checked.toSet())
        assertEquals("A is resolved away, B stays pending", listOf(b), fakePreferences.pendingOperationIds)
    }

    @Test
    fun journal_lateCompletionOfTheEarlierOperation_neverClearsTheLaterOne() = runTest(dispatcher) {
        val a = fakePreferences.beginExpenseSubmission()
        val b = fakePreferences.beginExpenseSubmission()

        fakePreferences.completeExpenseSubmission(a)

        assertEquals(listOf(b), fakePreferences.pendingOperationIds)
    }

    @Test
    fun saveExpense_emailNotVerified_mapsToVerifyMessage() = runTest(dispatcher) {
        fakeExpenses.insertResult = Result.failure(IllegalStateException("EMAIL_NOT_VERIFIED"))
        viewModel.onCategorySelect(expenseCategory)
        viewModel.onAmountChange("12,50")

        var error: String? = null
        viewModel.saveExpense(TransactionType.EXPENSE, onSuccess = {}, onError = { error = it })
        advanceUntilIdle()

        assertEquals(appString(R.string.auth_verify_required), error)
    }

    @Test
    fun saveExpense_projectedSpendOverBudget_firesBudgetAlert() = runTest(dispatcher) {
        fakePreferences.monthlyBudget.value = 100.0
        fakeExpenses.sumMonthResult = 95.0
        viewModel.onCategorySelect(expenseCategory)
        viewModel.onAmountChange("10,00")

        var alert: String? = null
        viewModel.saveExpense(
            TransactionType.EXPENSE,
            onSuccess = {},
            onError = {},
            onBudgetAlert = { alert = it },
        )
        advanceUntilIdle()

        assertTrue(alert.orEmpty().isNotEmpty())
    }

    @Test
    fun saveExpense_futureDateDoesNotQueryActualBudget() = runTest(dispatcher) {
        fakePreferences.monthlyBudget.value = 100.0
        fakeExpenses.sumMonthResult = 95.0
        viewModel.onCategorySelect(expenseCategory)
        viewModel.onAmountChange("10,00")
        val tomorrow = java.time.LocalDate.now().plusDays(1)
        viewModel.onDateChange(tomorrow.atStartOfDay(java.time.ZoneOffset.UTC).toInstant().toEpochMilli())

        var success = false
        var alert: String? = null
        viewModel.saveExpense(
            TransactionType.EXPENSE,
            onSuccess = { success = true },
            onError = {},
            onBudgetAlert = { alert = it },
        )
        advanceUntilIdle()

        assertTrue(success)
        assertNull(alert)
        assertFalse(fakeExpenses.sumMonthCalled)
    }

    @Test
    fun saveExpense_backdatedToEarlierMonth_doesNotProjectAgainstThisMonthsBudget() = runTest(dispatcher) {
        fakePreferences.monthlyBudget.value = 100.0
        fakeExpenses.sumMonthResult = 95.0
        viewModel.onCategorySelect(expenseCategory)
        viewModel.onAmountChange("10,00")
        // Material DatePicker hands back UTC midnight of the chosen day.
        val earlierMonth = java.time.LocalDate.now().minusMonths(2).withDayOfMonth(15)
        viewModel.onDateChange(earlierMonth.atStartOfDay(java.time.ZoneOffset.UTC).toInstant().toEpochMilli())

        var success = false
        var alert: String? = null
        viewModel.saveExpense(
            TransactionType.EXPENSE,
            onSuccess = { success = true },
            onError = {},
            onBudgetAlert = { alert = it },
        )
        advanceUntilIdle()

        assertTrue(success)
        assertNull(alert)
        assertFalse(fakeExpenses.sumMonthCalled)
    }

    @Test
    fun onDateChange_editingKeepsTheTransactionsTimeOfDay() {
        val zone = java.time.ZoneId.systemDefault()
        val original = java.time.LocalDateTime.of(2026, 5, 10, 7, 45, 30).atZone(zone).toInstant().toEpochMilli()
        viewModel.loadForEdit(
            Expense(id = "e1", amount = 5.0, dateMillis = original, categoryId = expenseCategory.id, note = "", transactionType = "expense"),
            listOf(expenseCategory),
        )

        // Material DatePicker hands back UTC midnight of the chosen day.
        viewModel.onDateChange(java.time.LocalDate.of(2026, 5, 3).atStartOfDay(java.time.ZoneOffset.UTC).toInstant().toEpochMilli())

        val expected = java.time.LocalDateTime.of(2026, 5, 3, 7, 45, 30).atZone(zone).toInstant().toEpochMilli()
        assertEquals(expected, viewModel.dateMillis.value)
    }

    @Test
    fun saveExpense_budgetCheckFailure_stillSucceedsAndSurfacesFallback() = runTest(dispatcher) {
        fakePreferences.monthlyBudget.value = 100.0
        fakeExpenses.sumMonthThrows = true
        viewModel.onCategorySelect(expenseCategory)
        viewModel.onAmountChange("10,00")

        var success = false
        var error: String? = null
        var alert: String? = null
        viewModel.saveExpense(
            TransactionType.EXPENSE,
            onSuccess = { success = true },
            onError = { error = it },
            onBudgetAlert = { alert = it },
        )
        advanceUntilIdle()

        assertTrue(success)
        assertNull(error)
        assertEquals(appString(R.string.error_budget_check_failed), alert)
        assertTrue(fakeExpenses.insertCalled)
    }

    @Test
    fun resetForm_clearsEverything() {
        viewModel.onCategorySelect(expenseCategory)
        viewModel.onAmountChange("42")
        viewModel.onNoteChange("something")

        viewModel.resetForm()

        assertNull(viewModel.selectedCategory.value)
        assertEquals("0", viewModel.amount.value)
        assertEquals("", viewModel.note.value)
        assertFalse(viewModel.isEditing)
    }

    @Test
    fun hasUnsavedChanges_falseForAFreshDraftUntilTheUserTypes() {
        viewModel.resetForm()

        assertFalse(viewModel.hasUnsavedChanges(TransactionType.EXPENSE))

        viewModel.onAmountChange("4,50")
        assertTrue(viewModel.hasUnsavedChanges(TransactionType.EXPENSE))
    }

    @Test
    fun hasUnsavedChanges_falseForAnUntouchedLoadedEdit() = runTest(dispatcher) {
        val existing = Expense(
            id = "e1",
            amount = 15.5,
            dateMillis = 1700000000000L,
            categoryId = "c1",
            note = "Groceries",
            transactionType = "expense",
        )
        viewModel.loadForEdit(existing, listOf(expenseCategory))
        advanceUntilIdle()

        // The loaded values are the baseline: an edit is not dirty just by existing.
        assertFalse(viewModel.hasUnsavedChanges(TransactionType.EXPENSE))
    }

    @Test
    fun hasUnsavedChanges_trueWhenALoadedEditIsModified() = runTest(dispatcher) {
        val existing = Expense(
            id = "e1",
            amount = 15.5,
            dateMillis = 1700000000000L,
            categoryId = "c1",
            note = "Groceries",
            transactionType = "expense",
        )
        viewModel.loadForEdit(existing, listOf(expenseCategory))
        advanceUntilIdle()

        viewModel.onAmountChange("15,50")
        assertFalse(
            "re-typing the same amount is not a change",
            viewModel.hasUnsavedChanges(TransactionType.EXPENSE),
        )

        viewModel.onNoteChange("Groceries and coffee")
        assertTrue(viewModel.hasUnsavedChanges(TransactionType.EXPENSE))

        viewModel.onNoteChange("Groceries")
        viewModel.onCategorySelect(incomeCategory)
        assertTrue(
            "switching the category/type is a change",
            viewModel.hasUnsavedChanges(TransactionType.INCOME),
        )
    }

    @Test
    fun hasUnsavedChanges_clearedAgainAfterResetForm() = runTest(dispatcher) {
        val existing = Expense(
            id = "e1",
            amount = 15.5,
            dateMillis = 1700000000000L,
            categoryId = "c1",
            note = "Groceries",
            transactionType = "expense",
        )
        viewModel.loadForEdit(existing, listOf(expenseCategory))
        advanceUntilIdle()
        viewModel.onNoteChange("changed")

        viewModel.resetForm()

        assertFalse(viewModel.hasUnsavedChanges(TransactionType.EXPENSE))
    }

    /**
     * The edit form is not interactive until the transaction (amount included) and the
     * dirty baseline are loaded. Rendering it earlier let a keystroke be overwritten by
     * the asynchronously loaded amount and left "close" with no baseline to compare to.
     */
    @Test
    fun loadForEdit_reportsDraftLoadingUntilValuesAndBaselineExist() = runTest(dispatcher) {
        val existing = Expense(
            id = "e1",
            amount = 15.5,
            dateMillis = 1700000000000L,
            categoryId = "c1",
            note = "Groceries",
            transactionType = "expense",
        )
        viewModel.loadForEdit(existing, listOf(expenseCategory))

        assertTrue("form must not be interactive yet", viewModel.isDraftLoading.value)
        assertFalse(
            "no baseline yet, so nothing can be dirty",
            viewModel.hasUnsavedChanges(TransactionType.EXPENSE),
        )

        advanceUntilIdle()

        assertFalse(viewModel.isDraftLoading.value)
        assertEquals("15,50", viewModel.amount.value)
        assertFalse(viewModel.hasUnsavedChanges(TransactionType.EXPENSE))
    }

    /**
     * Closing an edit while it is still loading and opening Add must give a blank form:
     * the superseded load used to finish afterwards and write the old amount (and a
     * matching baseline, so no discard prompt) into the new transaction.
     */
    @Test
    fun resetForm_cancelsAPendingEditLoad() = runTest(dispatcher) {
        val existing = Expense(
            id = "e1",
            amount = 15.5,
            dateMillis = 1700000000000L,
            categoryId = "c1",
            note = "Groceries",
            transactionType = "expense",
        )
        viewModel.loadForEdit(existing, listOf(expenseCategory))
        viewModel.resetForm()
        advanceUntilIdle()

        assertEquals("0", viewModel.amount.value)
        assertFalse(viewModel.isDraftLoading.value)
        assertFalse(viewModel.hasUnsavedChanges(TransactionType.EXPENSE))

        viewModel.onAmountChange("3,00")
        assertTrue(viewModel.hasUnsavedChanges(TransactionType.EXPENSE))
    }

    /**
     * A view model that never saw resetForm() (the form restored after process death)
     * must still guard typed input instead of treating a missing baseline as clean.
     */
    @Test
    fun hasUnsavedChanges_guardsAFreshViewModelWithoutResetForm() {
        assertFalse(viewModel.hasUnsavedChanges(TransactionType.EXPENSE))

        viewModel.onAmountChange("4,50")
        viewModel.onNoteChange("Lunch")

        assertTrue(viewModel.hasUnsavedChanges(TransactionType.EXPENSE))
    }

    @Test
    fun resetForm_clearsTheDraftLoadingState() {
        viewModel.resetForm()
        assertFalse(viewModel.isDraftLoading.value)
        assertFalse(viewModel.hasUnsavedChanges(TransactionType.EXPENSE))
    }

    @Test
    fun andE1_editStateInitializedFromExistingTransaction() = runTest(dispatcher) {
        val existing = Expense(id = "e1", amount = 15.5, dateMillis = 1700000000000L, categoryId = "c1", note = "Groceries", transactionType = "expense")
        viewModel.loadForEdit(existing, listOf(expenseCategory), ownerUid = "user-1")
        advanceUntilIdle()

        assertEquals("e1", viewModel.editingExpenseId.value)
        assertEquals("user-1", viewModel.editingOwnerUid.value)
        assertEquals("15,50", viewModel.amount.value)
        assertEquals("Groceries", viewModel.note.value)
        assertEquals(1700000000000L, viewModel.dateMillis.value)
        assertEquals(expenseCategory, viewModel.selectedCategory.value)
        assertEquals(TransactionType.EXPENSE, viewModel.loadedTransactionType.value)
        assertTrue(viewModel.isEditing)
    }

    @Test
    fun andE2_saveProducesRepositoryUpdateWithSameId() = runTest(dispatcher) {
        val existing = Expense(id = "e1", amount = 10.0, dateMillis = 1000L, categoryId = "c1", note = "Orig", transactionType = "expense")
        viewModel.loadForEdit(existing, listOf(expenseCategory))
        advanceUntilIdle()
        viewModel.onAmountChange("25,00")
        viewModel.onNoteChange("Updated Note")

        var succeeded = false
        viewModel.saveExpense(TransactionType.EXPENSE, onSuccess = { succeeded = true }, onError = {})
        advanceUntilIdle()

        assertTrue(succeeded)
        assertTrue(fakeExpenses.updateCalled)
        assertFalse(fakeExpenses.insertCalled)
        assertEquals("e1", fakeExpenses.lastUpdated?.id)
        assertEquals(25.0, fakeExpenses.lastUpdated?.amount)
        assertEquals("Updated Note", fakeExpenses.lastUpdated?.note)
    }

    @Test
    fun andE3_validationRejectsZeroAmountOnEdit() = runTest(dispatcher) {
        val existing = Expense(id = "e1", amount = 10.0, dateMillis = 1000L, categoryId = "c1", note = "Orig", transactionType = "expense")
        viewModel.loadForEdit(existing, listOf(expenseCategory))
        advanceUntilIdle()
        viewModel.onAmountChange("0")

        var error: String? = null
        viewModel.saveExpense(TransactionType.EXPENSE, onSuccess = {}, onError = { error = it })
        advanceUntilIdle()

        assertEquals(appString(R.string.error_amount_required), error)
        assertFalse(fakeExpenses.updateCalled)
        assertFalse(fakeExpenses.insertCalled)
    }

    @Test
    fun andE4_categoryTypeMismatchRejectsEditSave() = runTest(dispatcher) {
        val existing = Expense(id = "e1", amount = 10.0, dateMillis = 1000L, categoryId = "c1", note = "Orig", transactionType = "expense")
        viewModel.loadForEdit(existing, listOf(expenseCategory))
        advanceUntilIdle()
        viewModel.onCategorySelect(incomeCategory)

        var error: String? = null
        viewModel.saveExpense(TransactionType.EXPENSE, onSuccess = {}, onError = { error = it })
        advanceUntilIdle()

        assertTrue(error.orEmpty().isNotEmpty())
        assertFalse(fakeExpenses.updateCalled)
    }

    @Test
    fun andE5_missingOrDeletedCategoryLeavesSelectionNullAndBlocksSave() = runTest(dispatcher) {
        val existingWithDeletedCat = Expense(id = "e1", amount = 10.0, dateMillis = 1000L, categoryId = "deleted-cat", note = "Orig", transactionType = "expense")
        viewModel.loadForEdit(existingWithDeletedCat, listOf(expenseCategory))
        advanceUntilIdle()

        assertNull(viewModel.selectedCategory.value)

        var error: String? = null
        viewModel.saveExpense(TransactionType.EXPENSE, onSuccess = {}, onError = { error = it })
        advanceUntilIdle()

        assertEquals(appString(R.string.error_select_category), error)
        assertFalse(fakeExpenses.updateCalled)
    }

    @Test
    fun andE6_saveErrorPreservesFormStateAndResetsSaving() = runTest(dispatcher) {
        fakeExpenses.updateResult = Result.failure(RuntimeException("NETWORK_TIMEOUT"))
        val existing = Expense(id = "e1", amount = 10.0, dateMillis = 1000L, categoryId = "c1", note = "Orig", transactionType = "expense")
        viewModel.loadForEdit(existing, listOf(expenseCategory))
        advanceUntilIdle()
        viewModel.onAmountChange("30,00")
        viewModel.onNoteChange("Pending save")

        var error: String? = null
        var succeeded = false
        viewModel.saveExpense(TransactionType.EXPENSE, onSuccess = { succeeded = true }, onError = { error = it })
        advanceUntilIdle()

        assertFalse(succeeded)
        assertEquals(appString(R.string.auth_error_generic), error)
        assertFalse(viewModel.isSaving.value)
        assertEquals("30,00", viewModel.amount.value)
        assertEquals("Pending save", viewModel.note.value)
        assertEquals("e1", viewModel.editingExpenseId.value)
    }

    @Test
    fun andE7_secondSaveWhileFirstUnresolvedIsRejected() = runTest(dispatcher) {
        val existing = Expense(id = "e1", amount = 10.0, dateMillis = 1000L, categoryId = "c1", note = "Orig", transactionType = "expense")
        viewModel.loadForEdit(existing, listOf(expenseCategory))
        advanceUntilIdle()

        // First save claims lock
        viewModel.saveExpense(TransactionType.EXPENSE, onSuccess = {}, onError = {})
        // Immediate second save before idle is rejected
        var secondSaveTriggered = false
        viewModel.saveExpense(TransactionType.EXPENSE, onSuccess = { secondSaveTriggered = true }, onError = {})
        advanceUntilIdle()

        assertFalse(secondSaveTriggered)
        assertTrue(fakeExpenses.updateCalled)
    }

    @Test
    fun andE8_deletedTransactionDoesNotResurrect() = runTest(dispatcher) {
        fakeExpenses.updateResult = Result.failure(IllegalStateException("EXPENSE_NOT_FOUND"))
        val existing = Expense(id = "e1", amount = 10.0, dateMillis = 1000L, categoryId = "c1", note = "Orig", transactionType = "expense")
        viewModel.loadForEdit(existing, listOf(expenseCategory))
        advanceUntilIdle()

        var error: String? = null
        viewModel.saveExpense(TransactionType.EXPENSE, onSuccess = {}, onError = { error = it })
        advanceUntilIdle()

        assertEquals(appString(R.string.snackbar_transaction_not_found), error)
        assertFalse(fakeExpenses.insertCalled)
    }

    @Test
    fun andE9_authChangeAbortsMutation() = runTest(dispatcher) {
        val existing = Expense(id = "e1", amount = 10.0, dateMillis = 1000L, categoryId = "c1", note = "Orig", transactionType = "expense")
        viewModel.loadForEdit(existing, listOf(expenseCategory), ownerUid = "user-a")
        advanceUntilIdle()

        var error: String? = null
        viewModel.saveExpense(TransactionType.EXPENSE, onSuccess = {}, onError = { error = it }, currentUid = "user-b")
        advanceUntilIdle()

        assertEquals(appString(R.string.auth_error_generic), error)
        assertFalse(fakeExpenses.updateCalled)
        assertFalse(fakeExpenses.insertCalled)
    }

    // ---- F-06: draft restoration across process/configuration recreation -------------

    private fun newViewModel(handle: SavedStateHandle): AddExpenseViewModel =
        AddExpenseViewModel(
            ApplicationProvider.getApplicationContext(),
            fakeCategories,
            fakeExpenses,
            fakePreferences,
            handle,
        )

    @Test
    fun restoredNewDraftKeepsValuesTypeAndDirtyState() = runTest(dispatcher) {
        val handle = SavedStateHandle()
        val first = newViewModel(handle)
        first.bindOwner("user-a")
        first.setDraftType(TransactionType.INCOME)
        first.onCategorySelect(incomeCategory)
        first.onAmountChange("12,50")
        first.onNoteChange("planned income")
        advanceUntilIdle()

        val restored = newViewModel(handle)
        assertFalse(restored.bindOwner("user-a"))
        advanceUntilIdle()

        assertEquals("12,50", restored.amount.value)
        assertEquals("planned income", restored.note.value)
        assertEquals(TransactionType.INCOME, restored.draftType.value)
        assertEquals(incomeCategory.id, restored.selectedCategory.value?.id)
        // The baseline was the blank form this draft started from, so closing still
        // prompts: a restored draft must not look pristine.
        assertTrue(restored.hasUnsavedChanges(restored.draftType.value))
    }

    @Test
    fun restoredEditKeepsTheLoadedOriginalForAFieldLevelPatch() = runTest(dispatcher) {
        val handle = SavedStateHandle()
        val original = Expense(
            id = "e1",
            amount = 10.0,
            dateMillis = 1_770_000_000_000,
            categoryId = expenseCategory.id,
            note = "Original",
            transactionType = "expense",
        )
        val first = newViewModel(handle)
        first.bindOwner("user-a")
        first.loadForEdit(original, listOf(expenseCategory), ownerUid = "user-a")
        advanceUntilIdle()
        first.onAmountChange("15,00")
        first.onNoteChange("Changed")
        advanceUntilIdle()

        val restored = newViewModel(handle)
        assertFalse(restored.bindOwner("user-a"))
        advanceUntilIdle()

        assertEquals("e1", restored.editingExpenseId.value)
        assertEquals("15,00", restored.amount.value)
        assertEquals("Changed", restored.note.value)
        assertEquals(expenseCategory.id, restored.selectedCategory.value?.id)
        assertTrue(restored.hasUnsavedChanges(restored.draftType.value))

        restored.saveExpense(
            TransactionType.EXPENSE,
            onSuccess = {},
            onError = { error -> throw AssertionError(error) },
            currentUid = "user-a",
        )
        advanceUntilIdle()

        assertEquals("e1", fakeExpenses.lastUpdated?.id)
        // The original came back with the draft, so the edit remains a field-level patch
        // (AUS-104) instead of overwriting a concurrent edit of an unchanged field.
        assertEquals(original, fakeExpenses.lastUpdateOriginal)
        assertFalse(fakeExpenses.insertCalled)
    }

    @Test
    fun draftFromAnotherAccountIsDiscarded() = runTest(dispatcher) {
        val handle = SavedStateHandle()
        val first = newViewModel(handle)
        first.bindOwner("user-a")
        first.onAmountChange("12,50")
        first.onNoteChange("account A draft")
        advanceUntilIdle()

        val restored = newViewModel(handle)
        assertTrue(restored.bindOwner("user-b"))
        advanceUntilIdle()

        assertEquals("0", restored.amount.value)
        assertEquals("", restored.note.value)
        assertNull(restored.selectedCategory.value)
        assertNull(restored.editingExpenseId.value)
        assertFalse(restored.hasUnsavedChanges(restored.draftType.value))
    }

    @Test
    fun resetFormClearsTheSavedDraft() = runTest(dispatcher) {
        val handle = SavedStateHandle()
        val first = newViewModel(handle)
        first.bindOwner("user-a")
        first.onAmountChange("12,50")
        advanceUntilIdle()
        first.resetForm()
        advanceUntilIdle()

        val restored = newViewModel(handle)
        restored.bindOwner("user-a")
        advanceUntilIdle()

        assertEquals("0", restored.amount.value)
        assertEquals("", restored.note.value)
    }

    @Test
    fun restoredStaleEditReportsNotFoundWithoutInsertingTwice() = runTest(dispatcher) {
        val handle = SavedStateHandle()
        val stale = Expense(
            id = "deleted-while-away",
            amount = 10.0,
            dateMillis = 1_770_000_000_000,
            categoryId = expenseCategory.id,
            note = "Original",
            transactionType = "expense",
        )
        val first = newViewModel(handle)
        first.bindOwner("user-a")
        first.loadForEdit(stale, listOf(expenseCategory), ownerUid = "user-a")
        advanceUntilIdle()

        fakeExpenses.updateResult = Result.failure(IllegalStateException("EXPENSE_NOT_FOUND"))
        val restored = newViewModel(handle)
        restored.bindOwner("user-a")
        advanceUntilIdle()

        var error: String? = null
        restored.saveExpense(TransactionType.EXPENSE, onSuccess = {}, onError = { error = it }, currentUid = "user-a")
        advanceUntilIdle()

        assertEquals(appString(R.string.snackbar_transaction_not_found), error)
        assertTrue(fakeExpenses.updateCalled)
        // A stale edit is never recreated as a new row, and a restored draft does not
        // replay a save on its own.
        assertFalse(fakeExpenses.insertCalled)
        assertTrue(fakeExpenses.idempotencyKeys.isEmpty())
    }

    private fun appString(id: Int): String =
        ApplicationProvider.getApplicationContext<Application>().getString(id)

    private class FakeCategoryActions(initial: List<Category> = emptyList()) : CategoryActions {
        private val categoriesFlow = MutableStateFlow(initial)
        override val allCategories: Flow<List<Category>> = categoriesFlow
        fun setCategories(categories: List<Category>) {
            categoriesFlow.value = categories
        }

        override suspend fun insertCategory(category: Category) = Result.success("id")
        override suspend fun updateCategory(category: Category) = Result.success(Unit)
        override suspend fun updateCategoriesBatch(categories: List<Category>) = Result.success(Unit)
        override suspend fun deleteCategory(category: Category) = Result.success(Unit)
        override suspend fun deduplicateCategories() = Result.success(emptyList<String>())
        override suspend fun updateExpenseTypesForCategory(categoryId: String, transactionType: String) =
            Result.success(Unit)
        override suspend fun countExpensesForCategory(categoryId: String) = 0
    }

    private class FakeExpenseActions : ExpenseActions {
        override val allExpenses: Flow<List<Expense>> = MutableStateFlow(emptyList())
        override val dataTruncated: MutableStateFlow<Boolean> = MutableStateFlow(false)

        var accountId: String? = null
        override val currentRecordAccountId get() = accountId

        var insertGate: CompletableDeferred<Result<String>>? = null
        var insertResult: Result<String> = Result.success("new-id")
        var updateResult: Result<Unit> = Result.success(Unit)
        var sumMonthResult: Double = 0.0

        var clockRunsFast = false
        override suspend fun deviceClockRunsFast() = clockRunsFast
        var insertCalled = false
        var updateCalled = false
        var lastInserted: Expense? = null
        var lastUpdated: Expense? = null
        var lastUpdateOriginal: Expense? = null
        var sumMonthThrows = false
        var sumMonthCalled = false
        val idempotencyKeys = mutableListOf<String?>()
        /** Models a save that was only queued on the device. */
        var queues = false

        override suspend fun insertExpenseForAccount(
            expense: Expense,
            idempotencyKey: String,
            expectedUid: String?,
            onQueued: suspend () -> Unit,
        ): Result<String> {
            if (queues) onQueued()
            return insertExpense(expense, idempotencyKey)
        }

        override fun getExpensesInRange(startMillis: Long, endMillis: Long): Flow<List<Expense>> =
            MutableStateFlow(emptyList())

        override suspend fun insertExpense(expense: Expense, idempotencyKey: String?): Result<String> {
            insertCalled = true
            lastInserted = expense
            idempotencyKeys += idempotencyKey
            return insertGate?.await() ?: insertResult
        }

        override suspend fun updateExpense(expense: Expense, original: Expense?): Result<Unit> {
            updateCalled = true
            lastUpdated = expense
            lastUpdateOriginal = original
            return updateResult
        }

        override suspend fun deleteExpense(expense: Expense) = Result.success(Unit)
        override suspend fun duplicateExpense(expense: Expense) = Result.success(Unit)
        override suspend fun sumMonthExpenses(startMillis: Long, endMillis: Long, excludeExpenseId: String): Double {
            sumMonthCalled = true
            if (sumMonthThrows) throw IllegalStateException("FAILED_PRECONDITION")
            return sumMonthResult
        }
    }

    /**
     * PreferenceManager is backed by real DataStore file I/O on its own real dispatcher —
     * StandardTestDispatcher's advanceUntilIdle() has no way to fast-forward through that,
     * so a ViewModel depending on the concrete class hangs forever instead of failing fast
     * (found live: every saveExpense test hung until TransactionPreferences was extracted).
     *
     * The journal semantics below are implemented through the SAME storage-agnostic
     * policy object as the production [com.aus.ausgegeben.data.PreferenceManager]
     * ([com.aus.ausgegeben.data.PendingExpenseJournal]) — only the backing storage
     * differs (in-memory list vs sealed DataStore set). A fake must never support
     * semantics production lacks: the original single-slot production journal was
     * masked in tests by exactly such a stronger-than-production fake (DATA-2).
     */
    private class FakeTransactionPreferences : TransactionPreferences {
        val currency = MutableStateFlow("EUR")
        val monthlyBudget = MutableStateFlow<Double?>(null)
        val analyticsPeriod = MutableStateFlow("this_month")

        /** Every unresolved submission attempt, mirroring production's durable journal. */
        var journal: List<PendingExpenseOperation> = emptyList()
            private set

        val pendingOperationIds: List<String> get() = journal.map { it.operationId }

        override val currencyFlow: Flow<String> = currency
        override val monthlyBudgetFlow: Flow<Double?> = monthlyBudget
        override val analyticsPeriodFlow: Flow<String> = analyticsPeriod

        override suspend fun updateAnalyticsPeriodKey(storageKey: String) {
            analyticsPeriod.value = storageKey
        }

        override suspend fun beginExpenseSubmission(ownerUid: String?, content: Expense?, operationId: String?): String {
            val id = operationId ?: UUID.randomUUID().toString()
            journal = PendingExpenseJournal.append(
                journal,
                PendingExpenseOperation(id, System.currentTimeMillis(), content),
            )
            return id
        }

        override suspend fun dropExpenseContent(operationId: String) {
            journal = PendingExpenseJournal.dropContent(journal, operationId)
        }

        fun refuse(operationId: String) {
            journal = PendingExpenseJournal.refuse(journal, operationId)
        }

        override suspend fun completeExpenseSubmission(operationId: String) {
            journal = PendingExpenseJournal.complete(journal, operationId)
        }

        override suspend fun reconcilePendingExpenseSubmissions(exists: suspend (String) -> Boolean) {
            val resolved = PendingExpenseJournal.resolvedForRemoval(journal, System.currentTimeMillis(), exists = exists)
            if (resolved.isNotEmpty()) {
                val resolvedIds = resolved.map { it.operationId }.toSet()
                journal = journal.filterNot { it.operationId in resolvedIds }
            }
        }
    }
}
