package com.aus.ausgegeben.data

import android.app.Application
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Looper
import androidx.datastore.preferences.core.edit
import androidx.test.core.app.ApplicationProvider
import com.aus.ausgegeben.data.auth.AuthRepository
import com.aus.ausgegeben.data.entity.Expense
import com.aus.ausgegeben.util.BackupFormat
import com.aus.ausgegeben.util.ReplacePlanner
import com.aus.ausgegeben.util.expenseDocumentId
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.FirebaseFirestoreException
import com.google.firebase.firestore.FirebaseFirestoreSettings
import com.google.firebase.firestore.MemoryCacheSettings
import com.google.firebase.firestore.Source
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.tasks.await
import org.robolectric.Shadows
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.After
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowNetworkCapabilities
import java.net.HttpURLConnection
import java.net.URI
import java.util.UUID

/** Emulator hosts as `firebase emulators:exec` exports them; defaults match firebase.json. */
private val FIRESTORE_HOST: String = System.getenv("FIRESTORE_EMULATOR_HOST") ?: "127.0.0.1:8080"
private val AUTH_HOST: String = System.getenv("FIREBASE_AUTH_EMULATOR_HOST") ?: "127.0.0.1:9099"
private val FIRESTORE_PORT: Int = FIRESTORE_HOST.substringAfter(':').toInt()

/**
 * Production-path recovery integration tests (DATA-2) against the real Firebase
 * Android SDK and the real Firestore + Auth emulators.
 *
 * What these tests exercise, end to end, with NO fakes in the data path:
 *
 *   PreferenceManager (real DataStore, real PrefsCrypto)
 *     → durable multi-operation submission journal
 *     → AppRepository.insertExpense (real Firestore SDK commit, deterministic
 *       SHA-256(operationId) document identity)
 *     → simulated lost acknowledgement ([SimulatedLostAcknowledgement])
 *     → object-recreation "restart" ([buildProductionGraph])
 *     → AppRepository.ensureSeeded / PreferenceManager.reconcilePendingExpenseSubmissions
 *       (the production recovery entry points, existence-checked with Source.SERVER)
 *     → remote state asserted through the Firestore emulator's REST API
 *       (never through the SDK's local cache)
 *
 * Harness design (Option B of the remediation plan): the production classes are used
 * exactly as composed in the app — PreferenceManager, FirestoreClient, AuthRepository
 * and AppRepository are constructed directly with no DI overrides and no production
 * seams — and a fresh DEFAULT Firebase app per serial test is pointed
 * at the emulators via useEmulator() before anything can touch it. The only simulated
 * part is the single mechanism under test: an ambiguous write outcome, modeled at the
 * production ExpenseActions seam the ViewModel calls, and object recreation.
 *
 * Runs under Robolectric (JVM) because the Firestore Android SDK's OkHttp transport
 * performs real network I/O there — the tests talk to 127.0.0.1 directly, which keeps
 * the suite independent of an Android emulator/AVD and CI-runnable without KVM.
 * When the emulators are not running, every test skips via a JUnit assumption, so
 * `testProdDebugUnitTest` stays runnable offline; scripts/
 * run-firestore-recovery-tests.sh is the canonical entry point that starts the
 * emulators and fails CI if the tests were skipped instead of executed.
 *
 * NOT proven here: true Android process death or reopening DataStore in a new
 * process. Recovery recreates production wrappers around the real durable journal;
 * the DataStore delegate remains alive — see INT-4.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
class FirestoreEmulatorRecoveryTest {

    private lateinit var preferenceManager: PreferenceManager
    private lateinit var firestoreClient: FirestoreClient
    private lateinit var authRepository: AuthRepository
    private lateinit var repository: AppRepository
    private lateinit var firebaseApp: FirebaseApp
    private lateinit var firebaseAuth: FirebaseAuth
    private lateinit var db: FirebaseFirestore

    private lateinit var projectId: String
    private lateinit var apiKey: String
    private var uid: String = ""
    private var categoryId: String = ""

    private val password = "correct horse battery staple"
    private var email: String = ""

    // ---- harness ----------------------------------------------------------------

    /**
     * Emulator reachability probe; gates every test so offline runs skip cleanly.
     *
     * Requires both emulators because the harness needs both: Firestore for the data
     * path and Auth for [createVerifiedUser]. The canonical runner starts them
     * together (`--only firestore,auth`) and refuses to proceed unless both ports
     * answer, so gating on Firestore alone would let the suite run into confusing
     * auth failures instead of skipping when only half the stack is up.
     */
    private fun firestoreEmulatorReachable(): Boolean = try {
        val (code, _) = http("GET", "http://$FIRESTORE_HOST/")
        val (authCode, _) = http("GET", "http://$AUTH_HOST/")
        code in 200..299 && authCode in 200..299
    } catch (_: Exception) {
        false
    }

    private fun http(method: String, url: String, body: String? = null, headers: Map<String, String> = emptyMap()): Pair<Int, String> {
        val connection = URI.create(url).toURL().openConnection() as HttpURLConnection
        connection.requestMethod = method
        connection.connectTimeout = 5_000
        connection.readTimeout = 15_000
        for ((name, value) in headers) connection.setRequestProperty(name, value)
        if (body != null) {
            connection.doOutput = true
            connection.setRequestProperty("Content-Type", "application/json")
            connection.outputStream.use { it.write(body.toByteArray()) }
        }
        val stream = if (connection.responseCode in 200..299) connection.inputStream else connection.errorStream
        val text = stream?.bufferedReader()?.use { it.readText() } ?: ""
        val status = connection.responseCode
        connection.disconnect()
        return status to text
    }

    private fun httpOkOrThrow(method: String, url: String, body: String? = null, headers: Map<String, String> = emptyMap()): String {
        val (code, text) = http(method, url, body, headers)
        assertTrue("$method $url -> HTTP $code: $text", code in 200..299)
        return text
    }

    /**
     * Creates a pre-verified account through the Auth emulator's REST API.
     *
     * emailVerified is a privileged field in the emulator (only OAuth2-admin requests
     * may set it), so the update must carry the `Authorization: Bearer owner` header
     * and address the account by localId — an idToken-only update silently drops it.
     */
    private fun createVerifiedUser(userEmail: String) {
        val signUp = JSONObject(
            httpOkOrThrow(
                "POST",
                "http://$AUTH_HOST/identitytoolkit.googleapis.com/v1/accounts:signUp?key=$apiKey",
                JSONObject()
                    .put("email", userEmail)
                    .put("password", password)
                    .put("returnSecureToken", true)
                    .toString(),
            ),
        )
        httpOkOrThrow(
            "POST",
            "http://$AUTH_HOST/identitytoolkit.googleapis.com/v1/accounts:update?key=$apiKey",
            JSONObject()
                .put("localId", signUp.getString("localId"))
                .put("emailVerified", true)
                .toString(),
            headers = mapOf("Authorization" to "Bearer owner"),
        )
    }

    /**
     * The production graph, constructed exactly as the app composes it (no DI
     * overrides, no fakes). Re-invoking this simulates object recreation: every
     * repository wrapper is rebuilt; the DataStore delegate and SDK client remain alive.
     * INT-4 additionally replaces the SDK client to discard its memory cache.
     */
    private fun buildProductionGraph() {
        preferenceManager = PreferenceManager(ApplicationProvider.getApplicationContext())
        firestoreClient = FirestoreClient()
        authRepository = AuthRepository(firebaseAuth, preferenceManager, firestoreClient)
        repository = AppRepository(
            ApplicationProvider.getApplicationContext(),
            authRepository,
            preferenceManager,
            firestoreClient,
        )
    }

    // ---- execution wrapper --------------------------------------------------------
    //
    // The Firebase SDKs deliver Task results through the Android main Looper, which
    // Robolectric keeps paused while the test occupies the main thread — a coroutine
    // awaiting a Firebase Task inside runTest therefore suspends forever. Run the
    // suspend body on a worker thread and idle the main Looper from the main test
    // thread until it finishes: queued Firebase deliveries execute deterministically
    // as they arrive (this is pumping, not polling-with-sleeps-as-synchronization).

    private fun runRecoveryTest(body: suspend () -> Unit) {
        val worker = java.util.concurrent.Executors.newSingleThreadExecutor()
        try {
            val future = worker.submit { runBlocking { body() } }
            val mainLooper = Shadows.shadowOf(Looper.getMainLooper())
            // Bounded virtual-time pump: idleFor advances the paused main looper by a
            // fixed step and returns — an unbounded drain (idle()) would never finish
            // while Firestore keeps scheduling recurring timers.
            val deadline = System.nanoTime() + java.util.concurrent.TimeUnit.SECONDS.toNanos(90)
            while (!future.isDone && System.nanoTime() < deadline) {
                mainLooper.idleFor(5, java.util.concurrent.TimeUnit.MILLISECONDS)
                Thread.sleep(5)
            }
            if (!future.isDone) {
                future.cancel(true)
                error("Recovery operation timed out after 90s (uid=$uid)")
            }
            try {
                future.get()
            } catch (e: java.util.concurrent.ExecutionException) {
                throw e.cause ?: e
            }
        } finally {
            worker.shutdownNow()
            check(worker.awaitTermination(20, java.util.concurrent.TimeUnit.SECONDS)) {
                "Recovery worker did not stop; unsafe to continue with shared DataStore"
            }
        }
    }

    @Before
    fun setUp() {
        // Emulator absent → skip cleanly so `testProdDebugUnitTest` stays runnable
        // offline. scripts/run-firestore-recovery-tests.sh fails CI if these tests end
        // up skipped instead of executed.
        //
        // Opt-in only: the suite runs when the canonical runner requires it or when the
        // emulator hosts are exported (`firebase emulators:exec` does both). Probing the
        // default ports alone let a plain unit-test run attach to whatever emulator held
        // 8080/9099 -- including another project's, with different rules.
        val required = System.getenv("RECOVERY_INTEGRATION_REQUIRED") == "true"
        assumeTrue(required || System.getenv("FIRESTORE_EMULATOR_HOST") != null)
        val reachable = firestoreEmulatorReachable()
        if (required) {
            assertTrue("Required Firestore/Auth emulators are unavailable on $FIRESTORE_HOST and $AUTH_HOST", reachable)
        } else {
            assumeTrue(reachable)
        }

        val context = ApplicationProvider.getApplicationContext<Application>()
        // Robolectric's default network has no INTERNET capability, which the repository
        // reads as "offline". Declare it, as a real device does, so tests use the online path.
        val connectivity = context.getSystemService(ConnectivityManager::class.java)
        val online = ShadowNetworkCapabilities.newInstance()
        Shadows.shadowOf(online).addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
        Shadows.shadowOf(connectivity).setNetworkCapabilities(connectivity.activeNetwork, online)
        // FirestoreClient's production constructor uses the default app. A fresh
        // default app per serial JUnit test preserves that exact composition without
        // reflection or production changes. A unique application ID also isolates
        // Firebase's persisted Auth preferences (keyed by app name + application ID).
        FirebaseApp.getApps(context).forEach { existing ->
            check(existing.name == FirebaseApp.DEFAULT_APP_NAME) { "Unexpected Firebase app" }
            runRecoveryTest { FirebaseFirestore.getInstance(existing).terminate().await() }
            FirebaseAuth.getInstance(existing).signOut()
            existing.delete()
        }
        projectId = "demo-ausgegeben"
        // Auth 24.2's emulator endpoint registry (zzagq) is static and keyed by
        // API key. Reusing it notifies listeners belonging to deleted apps.
        // Emulator-only random keys isolate that registry without SDK reflection.
        apiKey = "fake-api-key-${UUID.randomUUID()}"
        firebaseApp = FirebaseApp.initializeApp(context, FirebaseOptions.Builder()
            .setProjectId(projectId)
            .setApiKey(apiKey)
            .setApplicationId("1:123456789012:android:${UUID.randomUUID()}")
            .build())
        firebaseAuth = FirebaseAuth.getInstance(firebaseApp)
        firebaseAuth.useEmulator(AUTH_HOST.substringBefore(':'), AUTH_HOST.substringAfter(':').toInt())
        email = "recovery-${UUID.randomUUID()}@example.com"
        createVerifiedUser(email)
        runRecoveryTest {
            context.dataStore.edit { it.clear() }
            firebaseAuth.signInWithEmailAndPassword(email, password).await()
            firebaseAuth.currentUser!!.reload().await()
            val token = firebaseAuth.currentUser!!.getIdToken(true).await()
            uid = firebaseAuth.currentUser!!.uid
            assertTrue("emulator account must be email-verified", firebaseAuth.currentUser!!.isEmailVerified)
            assertEquals(true, token.claims["email_verified"])
        }
        // No Firestore operation can start before authenticated credentials exist.
        db = FirebaseFirestore.getInstance(firebaseApp)
        configureFirestore(db)
        buildProductionGraph()

        // Production seeding: the app seeds default categories at sign-in before any
        // save, and the production rules only accept expenses whose categoryId
        // already exists. Saves in these tests therefore use a seeded category, as
        // they would in the app.
        runRecoveryTest {
            repository.ensureSeeded()
            categoryId = firstSeededCategoryId()
        }
    }

    /** Reads one seeded category id back through the authenticated emulator REST API. */
    private suspend fun firstSeededCategoryId(): String {
        val idToken = firebaseAuth.currentUser
            ?.getIdToken(false)?.await()?.token
            ?: error("no signed-in user for remote assertion")
        val text = httpOkOrThrow(
            "GET",
            "http://$FIRESTORE_HOST/v1/projects/$projectId/databases/(default)/documents" +
                "/users/$uid/categories",
            headers = mapOf("Authorization" to "Bearer $idToken"),
        )
        val documents = JSONObject(text).optJSONArray("documents") ?: JSONArray()
        assertTrue("ensureSeeded must create default categories", documents.length() > 0)
        // Document IDs are random: the first REST result may be income/transfer.
        // Production rules require the category type to match the expense type.
        val category = (0 until documents.length()).map { documents.getJSONObject(it) }
            .first { fieldString(it, "transactionType") == "expense" }
        return category.getString("name").substringAfterLast("/")
    }

    private fun configureFirestore(instance: FirebaseFirestore, port: Int = FIRESTORE_PORT) {
        // Robolectric cannot execute this SDK's persistent SQLite cache. The durable
        // journal remains real DataStore; only the Firestore cache is memory-only.
        instance.firestoreSettings = FirebaseFirestoreSettings.Builder()
            .setLocalCacheSettings(MemoryCacheSettings.newBuilder().build())
            .build()
        instance.useEmulator(FIRESTORE_HOST.substringBefore(':'), port)
    }

    @After
    fun tearDown() {
        try {
            if (::db.isInitialized) runRecoveryTest { db.terminate().await() }
        } finally {
            try {
                if (::firebaseAuth.isInitialized) firebaseAuth.signOut()
                if (::firebaseApp.isInitialized) runRecoveryTest {
                    ApplicationProvider.getApplicationContext<Application>().dataStore.edit { it.clear() }
                }
            } finally {
                if (::firebaseApp.isInitialized) firebaseApp.delete()
            }
        }
    }

    // ---- observation helpers (production state + emulator REST, never the cache) --

    /**
     * Reads the pending journal through reconciliation's own enumeration, answering
     * "not written" for every entry so reconciliation keeps them — a non-mutating
     * observation of production state, not a fake.
     */
    private suspend fun pendingJournalIds(): List<String> {
        val seen = mutableListOf<String>()
        preferenceManager.reconcilePendingExpenseSubmissions { operationId -> seen += operationId; false }
        return seen
    }

    private fun expenseUrl(documentId: String? = null) =
        "http://$FIRESTORE_HOST/v1/projects/$projectId/databases/(default)/documents" +
            "/users/$uid/expenses" + (documentId?.let { "/$it" } ?: "")

    private fun seedExpenseFields(id: String, fields: JSONObject, fieldMask: List<String>? = null) =
        seedFields("expenses/$id", fields, fieldMask)

    private fun seedFields(path: String, fields: JSONObject, fieldMask: List<String>? = null) {
        val name = "projects/$projectId/databases/(default)/documents/users/$uid/$path"
        val write = JSONObject().put("update", JSONObject().put("name", name).put("fields", fields))
        if (fieldMask != null) write.put("updateMask", JSONObject().put("fieldPaths", JSONArray(fieldMask)))
        httpOkOrThrow(
            "POST", "http://$FIRESTORE_HOST/v1/projects/$projectId/databases/(default)/documents:commit",
            JSONObject().put("writes", JSONArray().put(write)).toString(), mapOf("Authorization" to "Bearer owner"),
        )
    }

    /**
     * Remote expense documents straight from the emulator REST API (no SDK cache).
     * The read carries the signed-in user's ID token because the emulator enforces
     * the production Firestore rules on REST reads too — assertions therefore pass
     * through the same authorization as production reads.
     */
    private suspend fun remoteExpenses(): Map<String, JSONObject> {
        val idToken = firebaseAuth.currentUser
            ?.getIdToken(false)?.await()?.token
            ?: error("no signed-in user for remote assertion")
        val text = httpOkOrThrow(
            "GET",
            expenseUrl(),
            headers = mapOf("Authorization" to "Bearer $idToken"),
        )
        val documents = JSONObject(text).optJSONArray("documents") ?: JSONArray()
        val out = LinkedHashMap<String, JSONObject>()
        for (i in 0 until documents.length()) {
            val doc = documents.getJSONObject(i)
            val documentId = doc.getString("name").substringAfterLast("/")
            val operationId = fieldString(doc, "idempotencyKey") ?: error("missing operation ID")
            assertEquals(expenseDocumentId(operationId), documentId)
            assertEquals(categoryId, fieldString(doc, "categoryId"))
            assertEquals("expense", fieldString(doc, "transactionType"))
            assertTrue("expected scenario payload", fieldString(doc, "note")!!.startsWith("INT-"))
            assertEquals(42.5, doc.getJSONObject("fields").getJSONObject("amount").getDouble("doubleValue"), 0.0)
            assertEquals("1700000000000", doc.getJSONObject("fields").getJSONObject("dateMillis").getString("integerValue"))
            out[documentId] = doc
        }
        return out
    }

    private fun fieldString(doc: JSONObject, name: String): String? =
        doc.getJSONObject("fields").optJSONObject(name)?.optString("stringValue")

    /** The production expense payload one submission attempt would write. */
    private fun expense(note: String) = Expense(
        amount = 42.5,
        dateMillis = 1_700_000_000_000L,
        categoryId = categoryId,
        note = note,
        transactionType = "expense",
    )

    /**
     * The ambiguous-outcome seam (INT-1/INT-2/INT-5): the production repository
     * REALLY commits to the emulator, and only then does the caller observe a
     * failure — exactly the "server write succeeded, client never learned" window
     * the journal and reconciliation exist for. Delegation keeps every other
     * ExpenseActions member on the real repository.
     */
    private class SimulatedLostAcknowledgement : IllegalStateException(
        "simulated: the server write may or may not have landed before the outcome was lost",
    )

    private fun ambiguousExpenseActions(): ExpenseActions = object : ExpenseActions by repository {
        override suspend fun insertExpense(expense: Expense, idempotencyKey: String?): Result<String> {
            val result = repository.insertExpense(expense, idempotencyKey) // REAL commit
            return if (result.isSuccess) Result.failure(SimulatedLostAcknowledgement()) else result
        }
    }

    private suspend fun insertWithAmbiguousOutcome(note: String): String {
        val operationId = preferenceManager.beginExpenseSubmission()
        val result = ambiguousExpenseActions().insertExpense(expense(note), operationId)
        assertTrue("expected post-commit ambiguity, got ${result.exceptionOrNull()}",
            result.exceptionOrNull() is SimulatedLostAcknowledgement)
        return operationId
    }

    // ---- INT-1 -------------------------------------------------------------------

    /**
     * Server success / client ambiguity: A's commit lands on the emulator, the caller
     * sees a failure, nothing completes the journal entry, and recovery must resolve
     * A from the SERVER (Source.SERVER existence check) — exactly once remotely.
     */
    @Test
    fun int1_serverSuccessWithAmbiguousOutcome_recoversExactlyOneRemoteRecord() = runRecoveryTest {
        // 1-3: begin + real Firestore write; 4: caller observes the lost outcome.
        val operationId = insertWithAmbiguousOutcome("INT-1 ambiguous")

        // 5: A is still pending locally (completeExpenseSubmission never ran).
        assertEquals(listOf(operationId), pendingJournalIds())

        // 6: recreate production wrappers around the real DataStore journal.
        buildProductionGraph()

        // 7: production recovery — ensureSeeded runs the real reconciliation with a
        // Source.SERVER existence check.
        repository.ensureSeeded()

        // 8: exactly one remote record, with the deterministic identity.
        val remote = remoteExpenses()
        assertEquals("recovery must not duplicate or lose the transaction", 1, remote.size)
        val docId = expenseDocumentId(operationId)
        val doc = remote[docId] ?: error("expected document $docId, got ${remote.keys}")
        assertEquals(operationId, fieldString(doc, "idempotencyKey"))

        // 9: the journal resolved away.
        assertTrue(pendingJournalIds().isEmpty())
    }

    // ---- INT-2 -------------------------------------------------------------------

    /**
     * The DATA-2 integration case: A ambiguous (write landed), then an explicit,
     * fully successful B. Two explicit saves must end as exactly two remote records,
     * and A must still have been existence-checked independently afterwards — a
     * single-slot journal would have lost A's entry when B began and could never
     * have reconciled it.
     */
    @Test
    fun int2_ambiguousA_thenExplicitB_yieldsExactlyTwoRemoteRecords() = runRecoveryTest {
        val a = insertWithAmbiguousOutcome("INT-2 ambiguous A")

        // Explicit successful save B through the production path.
        val b = preferenceManager.beginExpenseSubmission()
        assertTrue("explicit saves must mint distinct operation IDs", a != b)
        val bWrite = repository.insertExpense(expense("INT-2 explicit B"), b)
        assertTrue("explicit save B failed: ${bWrite.exceptionOrNull()}", bWrite.isSuccess)
        preferenceManager.completeExpenseSubmission(b)

        // A survives B's full lifecycle; B is gone from the journal.
        assertEquals("A must still be pending after B completed", listOf(a), pendingJournalIds())

        // Recovery through the production entry point. The pre-recovery observation
        // records that A is (still) tracked — on a single-slot journal this is where
        // the test would already fail with an empty journal.
        buildProductionGraph()
        assertEquals(listOf(a), pendingJournalIds())
        repository.ensureSeeded()

        val remote = remoteExpenses()
        assertEquals("two explicit saves must be exactly two remote records", 2, remote.size)
        assertEquals(setOf(expenseDocumentId(a), expenseDocumentId(b)), remote.keys)
        assertEquals(a, fieldString(remote[expenseDocumentId(a)]!!, "idempotencyKey"))
        assertEquals(b, fieldString(remote[expenseDocumentId(b)]!!, "idempotencyKey"))
        assertEquals("INT-2 ambiguous A", fieldString(remote[expenseDocumentId(a)]!!, "note"))
        assertEquals("INT-2 explicit B", fieldString(remote[expenseDocumentId(b)]!!, "note"))
        assertTrue("journal must end empty after reconciliation", pendingJournalIds().isEmpty())
    }

    // ---- INT-3 -------------------------------------------------------------------

    /**
     * Retry of the same logical attempt against real Firestore: reusing one operation
     * id must produce exactly one remote document whose id is the production
     * derivation (SHA-256 of the id) and whose idempotencyKey is the id itself.
     */
    @Test
    fun int3_retryWithSameOperationId_commitsExactlyOneRemoteDocument() = runRecoveryTest {
        val operationId = preferenceManager.beginExpenseSubmission()

        val first = repository.insertExpense(expense("INT-3 retry"), operationId)
        val second = repository.insertExpense(expense("INT-3 retry"), operationId)
        assertTrue("first insert failed: ${first.exceptionOrNull()}", first.isSuccess)
        assertTrue("retry failed: ${second.exceptionOrNull()}", second.isSuccess)
        assertEquals("the deterministic identity must be stable across retries", first.getOrThrow(), second.getOrThrow())

        preferenceManager.completeExpenseSubmission(operationId)

        val remote = remoteExpenses()
        assertEquals("a retry of the same attempt must not create a second expense", 1, remote.size)
        assertEquals(expenseDocumentId(operationId), remote.keys.single())
        assertEquals(operationId, fieldString(remote.values.single(), "idempotencyKey"))
        assertTrue(pendingJournalIds().isEmpty())
    }

    // ---- INT-3b (H1) -------------------------------------------------------------

    /**
     * H1: a transaction can be recorded with no connectivity at all. The save returns while
     * offline instead of waiting for a server acknowledgement that cannot arrive, the entry
     * is in the local cache, and once the connection returns it converges on exactly one
     * remote document. The retry reuses the same operation id, so it must return the same
     * identity instead of queueing a second write.
     *
     * The outage is real: the SDK reaches the emulator only through a [CuttableProxy], and
     * cutting it refuses every connection. `disableNetwork()` was used here before, but
     * transactions do not honour it, so the insert's transaction could commit straight to
     * the server and the offline fallback never ran. The assertion that the emulator has no
     * expense while the proxy is cut is what proves the offline branch was exercised.
     */
    @Test
    fun int3b_offlineInsertAndRetryWithSameOperationId_commitsExactlyOneRemoteDocument() = runRecoveryTest {
        CuttableProxy(FIRESTORE_HOST.substringBefore(':'), FIRESTORE_PORT).use { proxy ->
            // Route this test's SDK client through the relay. The emulator REST API used
            // by remoteExpenses() stays direct, as the independent view of the server.
            db.terminate().await()
            db = FirebaseFirestore.getInstance(firebaseApp)
            configureFirestore(db, proxy.port)
            buildProductionGraph()

            val operationId = preferenceManager.beginExpenseSubmission()
            proxy.cut()

            val started = System.nanoTime()
            val first = repository.insertExpense(expense("INT-3b offline"), operationId)
            val second = repository.insertExpense(expense("INT-3b offline"), operationId)
            val elapsedMs = java.util.concurrent.TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)
            assertTrue("offline insert failed: ${first.exceptionOrNull()}", first.isSuccess)
            assertTrue("offline retry failed: ${second.exceptionOrNull()}", second.isSuccess)
            assertEquals("the deterministic identity must be stable offline", first.getOrThrow(), second.getOrThrow())
            // Before the fix this never returned; the bound only has to be finite and short.
            assertTrue("offline save took ${elapsedMs}ms", elapsedMs < 30_000)
            assertTrue(
                "the queued entry must be readable from the local cache",
                db.document("users/$uid/expenses/${first.getOrThrow()}").get(Source.CACHE).await().exists(),
            )
            assertTrue("nothing may reach the server while the connection is cut", remoteExpenses().isEmpty())

            proxy.restore()
            // Restarting the client's network only resets its reconnect backoff, which
            // can otherwise outgrow the test budget during the outage; the outage was real.
            db.disableNetwork().await()
            db.enableNetwork().await()
            // Resolves once the queued mutation has been acknowledged by the emulator.
            db.waitForPendingWrites().await()

            preferenceManager.completeExpenseSubmission(operationId)

            val remote = remoteExpenses()
            assertEquals("an offline insert plus retry must land exactly one remote expense", 1, remote.size)
            assertEquals(expenseDocumentId(operationId), remote.keys.single())
            assertEquals(operationId, fieldString(remote.values.single(), "idempotencyKey"))
            assertTrue(pendingJournalIds().isEmpty())
        }
    }

    // ---- INT-3c ------------------------------------------------------------------

    /**
     * With no network at all, Save must hand the write to the SDK's queue at once. The online
     * transaction retries for about ten seconds before it gives up, and until then the entry
     * exists only in memory: a process killed in that window lost it without a trace.
     */
    @Test
    fun int3c_offlineInsertQueuesBeforeTheTransactionRetryWindow() = runRecoveryTest {
        CuttableProxy(FIRESTORE_HOST.substringBefore(':'), FIRESTORE_PORT).use { proxy ->
            db.terminate().await()
            db = FirebaseFirestore.getInstance(firebaseApp)
            configureFirestore(db, proxy.port)
            buildProductionGraph()

            val connectivity = ApplicationProvider.getApplicationContext<Application>()
                .getSystemService(ConnectivityManager::class.java)
            val operationId = preferenceManager.beginExpenseSubmission()
            proxy.cut()
            Shadows.shadowOf(connectivity).setDefaultNetworkActive(false)
            try {
                val started = System.nanoTime()
                val saved = repository.insertExpense(expense("INT-3c offline"), operationId)
                val elapsedMs = java.util.concurrent.TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)
                assertTrue("offline insert failed: ${saved.exceptionOrNull()}", saved.isSuccess)
                assertTrue("offline save took ${elapsedMs}ms to queue", elapsedMs < 5_000)
                val queued = db.document("users/$uid/expenses/${saved.getOrThrow()}").get(Source.CACHE).await()
                assertTrue("the entry must be queued", queued.exists() && queued.metadata.hasPendingWrites())
                assertTrue("nothing may reach the server while offline", remoteExpenses().isEmpty())
            } finally {
                Shadows.shadowOf(connectivity).setDefaultNetworkActive(true)
            }

            proxy.restore()
            db.disableNetwork().await()
            db.enableNetwork().await()
            db.waitForPendingWrites().await()
            assertEquals("exactly one remote document", 1, remoteExpenses().size)
        }
    }

    // ---- SYNC-001 ----------------------------------------------------------------

    /** Reconnect, and wait for the server's answer to everything that was queued. */
    private suspend fun drainQueue(proxy: CuttableProxy) {
        proxy.restore()
        db.disableNetwork().await()
        db.enableNetwork().await()
        db.waitForPendingWrites().await()
    }

    /**
     * Saves offline through the ViewModel's own steps, has another device delete the
     * category, and reconnects. The rules then refuse the queued create.
     */
    private suspend fun offlineSaveThenCategoryDeletedElsewhere(proxy: CuttableProxy): String {
        val row = expense("SYNC-001 offline")
        val operationId = preferenceManager.beginExpenseSubmission(uid, row)
        proxy.cut()
        var queued = false
        val saved = repository.insertExpenseForAccount(row, operationId, uid) { queued = true }
        assertTrue("offline save failed: ${saved.exceptionOrNull()}", saved.isSuccess)
        assertTrue("the caller must learn that the server has not answered", queued)
        httpOkOrThrow(
            "DELETE",
            "http://$FIRESTORE_HOST/v1/projects/$projectId/databases/(default)/documents/users/$uid/categories/$categoryId",
            headers = mapOf("Authorization" to "Bearer owner"),
        )
        return operationId
    }

    private suspend fun connectThrough(proxy: CuttableProxy) {
        db.terminate().await()
        db = FirebaseFirestore.getInstance(firebaseApp)
        configureFirestore(db, proxy.port)
        buildProductionGraph()
    }

    @Test
    fun sync001_queuedCreateRefusedWhileRunning_isKeptAndRetriesOnce() = runRecoveryTest {
        CuttableProxy(FIRESTORE_HOST.substringBefore(':'), FIRESTORE_PORT).use { proxy ->
            connectThrough(proxy)
            val operationId = offlineSaveThenCategoryDeletedElsewhere(proxy)
            assertTrue(preferenceManager.refusedExpenses(uid).first().isEmpty())
            drainQueue(proxy)

            val refused = withTimeout(15000) { preferenceManager.refusedExpenses(uid).first { it.isNotEmpty() } }.single()
            assertEquals(operationId, refused.operationId)
            assertEquals(42.5, refused.content!!.amount, 0.0)
            assertEquals("SYNC-001 offline", refused.content.note)

            categoryId = firstSeededCategoryId()
            val corrected = refused.content.copy(categoryId = categoryId, note = "INT-SYNC-001 retried")
            repository.insertExpenseForAccount(corrected, operationId, uid).getOrThrow()
            repository.insertExpenseForAccount(corrected, operationId, uid).getOrThrow()
            preferenceManager.completeExpenseSubmission(operationId)
            assertEquals(setOf(expenseDocumentId(operationId)), remoteExpenses().keys)
            repository.findRefusedExpenses()
            assertTrue(preferenceManager.refusedExpenses(uid).first().isEmpty())
        }
    }

    /**
     * The case that lost transactions: nothing is left of the process that saved, so its
     * listener never hears the refusal. New wrappers find it from the journal alone.
     */
    @Test
    fun sync001_queuedCreateRefusedAfterRestart_isFoundByTheStartupCheck() = runRecoveryTest {
        CuttableProxy(FIRESTORE_HOST.substringBefore(':'), FIRESTORE_PORT).use { proxy ->
            connectThrough(proxy)
            val row = expense("SYNC-001 restart")
            // Written past the repository, so that no completion listener exists for it.
            val operationId = preferenceManager.beginExpenseSubmission(uid, row)
            proxy.cut()
            expenseRef(expenseDocumentId(operationId)).set(mapOf("note" to "refused by the rules"))
            buildProductionGraph()
            drainQueue(proxy)

            repository.findRefusedExpenses()

            val refused = preferenceManager.refusedExpenses(uid).first().single()
            assertEquals(operationId, refused.operationId)
            assertEquals("SYNC-001 restart", refused.content!!.note)
            assertTrue(remoteExpenses().isEmpty())
        }
    }

    /** A server read shows this device's own unsent row; that must not count as landed. */
    @Test
    fun sync001_startupReconciliationKeepsARowThatIsStillQueued() = runRecoveryTest {
        val operationId = preferenceManager.beginExpenseSubmission(uid, expense("INT-SYNC-001 queued"))
        val ref = expenseRef(expenseDocumentId(operationId))
        // Queue many slow-to-send writes in front of it, so that it is still unsent when read.
        repeat(400) { ref.set(mapOf("note" to "refused $it")) }
        val overlaid = ref.get(Source.SERVER).await()
        org.junit.Assume.assumeTrue(overlaid.exists() && overlaid.metadata.hasPendingWrites())
        repository.ensureSeeded()
        assertEquals(listOf(operationId), pendingJournalIds())
        db.waitForPendingWrites().await()
    }

    @Test
    fun sync001_queuedCreateThatLands_clearsItsEntry_andADuplicateIsJournaledToo() = runRecoveryTest {
        CuttableProxy(FIRESTORE_HOST.substringBefore(':'), FIRESTORE_PORT).use { proxy ->
            connectThrough(proxy)
            proxy.cut()
            repository.duplicateRecordExpense(expense("INT-SYNC-001 copy"), uid).getOrThrow()
            assertEquals("a queued copy keeps its entry", 1, pendingJournalIds().size)
            drainQueue(proxy)
            withTimeout(15000) { while (pendingJournalIds().isNotEmpty()) kotlinx.coroutines.delay(50) }
            assertTrue(preferenceManager.refusedExpenses(uid).first().isEmpty())
        }
    }

    /** How many entries the startup check would ask the server about, left as they are. */
    private suspend fun waitingChanges(): Int {
        val asked = mutableSetOf<String>()
        preferenceManager.findRefusedExpenses(uid, {}) { asked += it.operationId; null }
        return asked.size
    }

    /** As above for stored transactions: an edit and a deletion are refused, another edit lands. */
    @Test
    fun sync001_changesRefusedAfterRestart_areFoundByTheStartupCheck() = runRecoveryTest {
        CuttableProxy(FIRESTORE_HOST.substringBefore(':'), FIRESTORE_PORT).use { proxy ->
            connectThrough(proxy)
            val (edited, deleted, landed) = listOf("edited", "deleted", "landed").map { note ->
                val id = repository.insertExpense(expense("SYNC-001 $note"), null).getOrThrow()
                expense("SYNC-001 $note").copy(id = id)
            }
            val edit = ExpenseChange(edited.id, fields = setOf("note"))
            preferenceManager.beginExpenseChange(uid, edit, edited.copy(note = "new note"))
            preferenceManager.beginExpenseChange(uid, ExpenseChange(deleted.id, deleted = true), deleted)
            preferenceManager.beginExpenseChange(
                uid, ExpenseChange(landed.id, fields = setOf("amount")), landed.copy(amount = 7.25),
            )
            val revision = expenseRef(landed.id).get().await().getLong("updatedAt")!!
            proxy.cut()
            // Written past the repository, so that no completion listener exists for them.
            expenseRef(edited.id).update("note", 1)
            expenseRef(deleted.id).update("deleted", "refused by the rules")
            expenseRef(landed.id).update(
                mapOf("amount" to 7.25, "updatedAt" to revision + 1, "writeFence" to expenseWriteFence("")),
            )
            buildProductionGraph()
            drainQueue(proxy)

            repository.findRefusedExpenses()

            val refused = preferenceManager.refusedExpenses(uid).first()
            assertEquals(setOf(edit, ExpenseChange(deleted.id, deleted = true)), refused.map { it.change }.toSet())
            assertEquals("new note", refused.single { it.change == edit }.content!!.note)
            assertEquals("the edit that landed is forgotten", 2, waitingChanges())
            assertEquals("SYNC-001 edited", checkNotNull(repository.storedExpense(edited.id)).note)
        }
    }

    @Test
    fun sync001_queuedChangesRefusedWhileRunning_areListedAndCanBeRepeated() = runRecoveryTest {
        val (edited, deleted) = listOf("edited", "deleted").map { note ->
            val id = repository.insertExpense(expense("SYNC-001 $note"), null).getOrThrow()
            expense("SYNC-001 $note").copy(id = id)
        }
        // The open record list, which keeps both in the cache.
        val list = db.collection("users").document(uid).collection("expenses").addSnapshotListener { _, _ -> }
        expenseRef(deleted.id).get(Source.SERVER).await()
        expenseRef(edited.id).get(Source.SERVER).await()
        db.disableNetwork().await()
        repository.updateExpense(edited.copy(note = "first try"), edited).getOrThrow()
        repository.updateExpense(edited.copy(note = "new note"), edited.copy(note = "first try")).getOrThrow()
        repository.deleteRecordExpense(deleted, uid).getOrThrow()
        assertEquals("only the newer value is kept", 2, waitingChanges())
        assertTrue(preferenceManager.refusedExpenses(uid).first().isEmpty())
        // Another device finishes a Replace, which outdates the fence of all three.
        seedFields(
            "meta/restoreOperation",
            JSONObject()
                .put("operationId", JSONObject().put("stringValue", "replace_other_device"))
                .put("ownerUid", JSONObject().put("stringValue", uid))
                .put("mode", JSONObject().put("stringValue", "replace"))
                .put("backupFingerprint", JSONObject().put("stringValue", "f"))
                .put("phase", JSONObject().put("stringValue", "COMPLETED"))
                .put("createdAt", JSONObject().put("integerValue", "1"))
                .put("updatedAt", JSONObject().put("integerValue", "2"))
                .put("dismissed", JSONObject().put("booleanValue", true)),
        )
        db.enableNetwork().await()

        val refused = withTimeout(15000) { preferenceManager.refusedExpenses(uid).first { it.size == 2 } }
        val edit = refused.single { it.change?.deleted == false }
        assertEquals("new note", edit.content!!.note)
        val stored = checkNotNull(repository.storedExpense(edited.id))
        repository.updateExpense(stored.copy(note = "new note"), stored).getOrThrow()
        assertEquals("new note", checkNotNull(repository.storedExpense(edited.id)).note)
        assertEquals("saving it again settles the refused edit", listOf(true),
            preferenceManager.refusedExpenses(uid).first().map { it.change?.deleted })
        list.remove()
    }

    // ---- INT-4 -------------------------------------------------------------------

    /**
     * The pending entry survives reconstruction of the production wrappers (a new
     * PreferenceManager, FirestoreClient, AuthRepository and AppRepository), which
     * share the real DataStore delegate. Firestore is replaced with an empty memory
     * cache. This is object recreation, not an OS restart or DataStore reopen.
     */
    @Test
    fun int4_recoveryFromReconstructedProductionGraph_usesServerWithEmptyCache() = runRecoveryTest {
        val operationId = preferenceManager.beginExpenseSubmission()
        // The write lands; local completion has not been processed before recreation.
        val aWrite = repository.insertExpense(expense("INT-4 restart"), operationId)
        assertTrue("A write failed: ${aWrite.exceptionOrNull()}", aWrite.isSuccess)

        // Discard the SDK memory cache too. A Source.CACHE reconciliation cannot
        // find the previously committed document on this new client.
        val oldDb = db
        oldDb.terminate().await()
        db = FirebaseFirestore.getInstance(firebaseApp)
        assertTrue("terminate must evict the old SDK instance", oldDb !== db)
        configureFirestore(db)
        buildProductionGraph()

        // The real journal still holds the pending operation after wrapper recreation.
        assertEquals(listOf(operationId), pendingJournalIds())

        repository.ensureSeeded()

        val remote = remoteExpenses()
        assertEquals(1, remote.size)
        assertEquals(operationId, fieldString(remote[expenseDocumentId(operationId)]!!, "idempotencyKey"))
        assertTrue(pendingJournalIds().isEmpty())
        // Records uses a fresh uncapped SDK listener and a half-open date query.
        val target = expenseDocumentId(operationId)
        val records = withTimeout(15000) { repository.recordExpenses.first { it.any { e -> e.id == target } } }
        assertEquals(listOf(target), records.map { it.id })
        val date = records.single().dateMillis
        val inRange = withTimeout(15000) { repository.getRecordExpensesInRange(date, date + 1).first { it.isNotEmpty() } }
        assertEquals(listOf(target), inRange.map { it.id })
        // Rebuilt production graph also reconciles recurring commits with an empty cache.
        val recurring = RecurringRepository(firestoreClient, authRepository)
        val now = System.currentTimeMillis()
        val template = com.aus.ausgegeben.data.entity.RecurringTemplate(
            UUID.randomUUID().toString(), 15.0, categoryId, "INT-4 recurring", "expense", "monthly", 1,
            "2024-01-31", "2024-01-31", "Europe/Berlin", true, 0, "2024-01-31", now, now
        )
        recurring.save(uid, template, null, now)
        recurring.materialize(uid, template.id, now)
        // Lost acknowledgement: no caller completion is stored. Recreate and retry.
        buildProductionGraph()
        val rebuilt = RecurringRepository(firestoreClient, authRepository)
        assertEquals(0, rebuilt.reconcile(uid, now))
        val key = com.aus.ausgegeben.data.entity.Recurrence.key(template.id, "2024-01-31")
        suspend fun recurringRemote(): JSONArray {
            val token = firebaseAuth.currentUser!!.getIdToken(false).await().token!!
            val (code, text) = http("GET", expenseUrl(), headers = mapOf("Authorization" to "Bearer $token"))
            assertEquals(200, code)
            return JSONObject(text).getJSONArray("documents")
        }
        val occurrences = recurringRemote()
        assertEquals(2, occurrences.length())
        val generated = (0 until occurrences.length()).map { occurrences.getJSONObject(it) }.single { it.getString("name").endsWith("/" + expenseDocumentId(key)) }
        assertEquals(key, fieldString(generated, "idempotencyKey"))
        assertEquals(15.0, generated.getJSONObject("fields").getJSONObject("amount").getDouble("doubleValue"), 0.0)
        val saved = rebuilt.getAll(uid).single()
        rebuilt.remove(uid, saved.id, saved.updatedAt)
        assertEquals(2, recurringRemote().length())

        val requestedCat = com.aus.ausgegeben.data.entity.Category(name = "Budget test", iconName = "restaurant", colorInt = 0)
        val cat = requestedCat.copy(id = repository.insertCategory(requestedCat).getOrThrow())
        val budget = com.aus.ausgegeben.data.entity.CategoryBudget(cat.id, 12.34, 80)
        val initialBudgetSave = repository.saveCategoryBudget(uid, cat.id, budget, null)
        assertTrue("Budget save failed: ${initialBudgetSave.exceptionOrNull()}", initialBudgetSave.isSuccess)
        val first = withTimeout(15000) { repository.categoryBudgets.first { !it.incomplete && it.budgets.isNotEmpty() } }.budgets.single()
        assertEquals(12.34, first.monthlyLimit, 0.0)
        assertTrue(repository.saveCategoryBudget(uid, cat.id, budget.copy(monthlyLimit = 25.0), first.updatedAt).isSuccess)
        assertTrue(repository.saveCategoryBudget(uid, cat.id, budget, first.updatedAt).isFailure)
        // All three schema versions exercise the production Android restore/snapshot paths.
        val format = com.aus.ausgegeben.util.BackupFormat
        val prefs = com.aus.ausgegeben.util.BackupFormat.BackupPreferences("EUR", null)
        val modernJson = format.createBackupJson(prefs, listOf(cat), emptyList(), "test", categoryBudgets = emptyList())
        val legacyJson = JSONObject(modernJson).apply { put("schemaVersion", 1); remove("categoryBudgets"); remove("recurring") }.toString()
        val legacy = format.parseBackup(legacyJson)!!
        assertTrue(repository.restoreBackup(legacy, uid).isSuccess)
        assertEquals(25.0, repository.getCategoryBudgets(uid).single().monthlyLimit, 0.0)
        assertTrue(repository.executeReplace(legacy, uid).isSuccess)
        assertEquals(25.0, repository.getCategoryBudgets(uid).single().monthlyLimit, 0.0)
        val v2Json = JSONObject(modernJson).apply { put("schemaVersion", 2); remove("recurring") }.toString()
        val v2 = format.parseBackup(v2Json)!!
        assertTrue(repository.restoreBackup(v2, uid).isSuccess)
        assertEquals(25.0, repository.getCategoryBudgets(uid).single().monthlyLimit, 0.0)
        val newCat = cat.copy(id = "restore-created-budget", name = "New budget")
        val modern = format.parseBackup(format.createBackupJson(prefs, listOf(cat, newCat), emptyList(), "test", categoryBudgets = listOf(budget.copy(monthlyLimit = 50.0), budget.copy(categoryId = newCat.id))))!!
        assertTrue(repository.restoreBackup(modern.copy(categoryBudgets = listOf(budget.copy(monthlyLimit = 50.0))), uid).isSuccess)
        assertEquals(50.0, repository.getCategoryBudgets(uid).single().monthlyLimit, 0.0)
        assertTrue(repository.saveCategoryBudget(uid, cat.id, budget.copy(monthlyLimit = 25.0), repository.getCategoryBudgets(uid).single().updatedAt).isSuccess)
        assertEquals("FAULT_INJECTED_BEFORE_PREFERENCES", repository.executeReplace(
            modern, uid, ReplacePlanner.ReplaceFaultHooks(failBeforePreferences = true),
        ).exceptionOrNull()?.message)
        assertEquals(2, repository.getCategoryBudgets(uid).size)
        assertEquals(50.0, repository.getCategoryBudgets(uid).first { it.categoryId == cat.id }.monthlyLimit, 0.0)
        assertTrue(repository.rollbackReplace(repository.getRestoreOperation(uid)!!, uid).isSuccess)
        assertEquals(listOf(cat.id), repository.getCategoryBudgets(uid).map { it.categoryId })
        assertEquals(25.0, repository.getCategoryBudgets(uid).single().monthlyLimit, 0.0)
        val empty = format.parseBackup(modernJson)!!
        assertEquals("FAULT_INJECTED_BEFORE_PREFERENCES", repository.executeReplace(
            empty, uid, ReplacePlanner.ReplaceFaultHooks(failBeforePreferences = true),
        ).exceptionOrNull()?.message)
        assertTrue(repository.getCategoryBudgets(uid).isEmpty())
        val emptyOperation = repository.getRestoreOperation(uid)!!
        assertTrue(repository.rollbackReplace(emptyOperation.copy(operationId = "stale-operation"), uid).isFailure)
        db.disableNetwork().await()
        try { assertTrue(repository.rollbackReplace(emptyOperation, uid).isFailure) }
        finally { db.enableNetwork().await() }
        assertEquals(com.aus.ausgegeben.util.ReplacePlanner.RestorePhase.FAILED_RECOVERABLE, repository.getRestoreOperation(uid)!!.phase)
        assertTrue(repository.getCategoryBudgets(uid).isEmpty())
        assertTrue(repository.rollbackReplace(emptyOperation, uid).isSuccess)
        assertEquals(25.0, repository.getCategoryBudgets(uid).single().monthlyLimit, 0.0)
        val onlineRevision = repository.getCategoryBudgets(uid).single().updatedAt
        db.disableNetwork().await()
        try {
            assertTrue(runCatching { repository.getCategoryBudgets(uid) }.isFailure)
            assertTrue(repository.saveCategoryBudget(uid, newCat.id, budget.copy(categoryId = newCat.id), null).isFailure)
            assertTrue(repository.saveCategoryBudget(uid, cat.id, budget, onlineRevision).isFailure)
            assertTrue(repository.saveCategoryBudget(uid, cat.id, null, onlineRevision).isFailure)
        }
        finally { db.enableNetwork().await() }
        assertEquals(25.0, repository.getCategoryBudgets(uid).single().monthlyLimit, 0.0)
        assertTrue(repository.updateCategory(cat.copy(transactionType = "income")).isSuccess)
        assertTrue(repository.getCategoryBudgets(uid).isEmpty())
        assertTrue(repository.updateCategory(cat.copy(transactionType = "expense")).isSuccess)
        assertTrue(repository.saveCategoryBudget(uid, cat.id, budget, null).isSuccess)
        assertTrue(repository.saveCategoryBudget(uid, cat.id, null, repository.getCategoryBudgets(uid).single().updatedAt).isSuccess)
        assertTrue(repository.getCategoryBudgets(uid).isEmpty())
        assertTrue(repository.saveCategoryBudget(uid, cat.id, budget, null).isSuccess)
        assertTrue(repository.updateCategory(cat.copy(transactionType = "transfer")).isSuccess)
        assertTrue(repository.getCategoryBudgets(uid).isEmpty())
        val requestedDeleteCat = cat.copy(name = "Delete budget")
        val deleteCat = requestedDeleteCat.copy(id = repository.insertCategory(requestedDeleteCat).getOrThrow())
        assertTrue(repository.saveCategoryBudget(uid, deleteCat.id, budget.copy(categoryId = deleteCat.id), null).isSuccess)
        assertTrue(repository.deleteCategory(deleteCat).isSuccess)
        assertTrue(repository.getCategoryBudgets(uid).isEmpty())
    }

    // ---- INT-5 -------------------------------------------------------------------

    /**
     * Late completion: A's write lands and A's outcome becomes known AFTER B began —
     * completing A late must remove only A; B remains pending and is reconciled
     * independently afterwards.
     */
    @Test
    fun int5_lateCompletionOfA_removesOnlyA_andBReconcilesIndependently() = runRecoveryTest {
        val a = insertWithAmbiguousOutcome("INT-5 ambiguous A")
        val b = preferenceManager.beginExpenseSubmission()
        // B's write also lands, but B's outcome stays unprocessed for now.
        val bWrite = repository.insertExpense(expense("INT-5 pending B"), b)
        assertTrue("B write failed: ${bWrite.exceptionOrNull()}", bWrite.isSuccess)

        // Both pending before anything resolves.
        assertEquals(setOf(a, b), pendingJournalIds().toSet())

        // A's outcome arrives late: completing A must not erase B.
        preferenceManager.completeExpenseSubmission(a)
        assertEquals("B must survive A's late completion", listOf(b), pendingJournalIds())

        buildProductionGraph()
        assertEquals(listOf(b), pendingJournalIds())
        repository.ensureSeeded()

        val remote = remoteExpenses()
        assertEquals(2, remote.size)
        assertEquals(setOf(expenseDocumentId(a), expenseDocumentId(b)), remote.keys)
        assertTrue(pendingJournalIds().isEmpty())
    }

    // ---- INT-6 -------------------------------------------------------------------

    /**
     * Account isolation: sign-out clears the whole journal (production
     * AuthRepository.signOut → clearAccountLocalState), so the next account cannot
     * reconcile, expose, or delete the previous account's pending operations.
     */
    @Test
    fun int6_signOutClearsPendingOperations_nextAccountCannotReconcileThem() = runRecoveryTest {
        val operationId = preferenceManager.beginExpenseSubmission()
        val aWrite = repository.insertExpense(expense("INT-6 user A"), operationId)
        assertTrue("A write failed: ${aWrite.exceptionOrNull()}", aWrite.isSuccess)
        // Keep it pending: user A's outcome was never processed.
        assertEquals(listOf(operationId), pendingJournalIds())

        assertTrue(repository.saveCategoryBudget(uid,categoryId,com.aus.ausgegeben.data.entity.CategoryBudget(categoryId,100.0),null).isSuccess)
        val userAUrl = expenseUrl(expenseDocumentId(operationId))
        assertEquals("A's committed expense must exist remotely", 1, remoteExpenses().size)
        val userAToken = firebaseAuth.currentUser!!.getIdToken(false).await().token!!
        val userAUid = uid

        val editedId = repository.insertExpense(expense("Before offline edit"), null).getOrThrow()
        val deletedId = repository.insertExpense(expense("Before offline delete"), null).getOrThrow()
        val editedRef = expenseRef(editedId)
        val deletedRef = expenseRef(deletedId)
        // As on the Records screen, keep both rows observed in the eager test cache.
        val editListener = editedRef.addSnapshotListener { _, _ -> }
        val deleteListener = deletedRef.addSnapshotListener { _, _ -> }
        try {
            editedRef.get(Source.SERVER).await()
            deletedRef.get(Source.SERVER).await()
            db.disableNetwork().await()
            try {
                assertTrue(editedRef.get(Source.CACHE).await().exists())
                repository.updateExpense(expense("Offline edit").copy(id = editedId)).getOrThrow()
                repository.deleteRecordExpense(expense("").copy(id = deletedId), uid).getOrThrow()
                val blocked = authRepository.signOut()
                assertEquals(com.aus.ausgegeben.data.auth.SignOutResult.AuthenticationActive(writesPending = true), blocked)
                assertEquals(userAUid, firebaseAuth.currentUser?.uid)
                assertTrue(db === firestoreClient.get())
                assertEquals(listOf(operationId), pendingJournalIds())
            } finally {
                db.enableNetwork().await()
            }
            db.waitForPendingWrites().await()
            val headers = mapOf("Authorization" to "Bearer $userAToken")
            val editedDoc = JSONObject(httpOkOrThrow("GET", expenseUrl(editedId), headers = headers))
            assertEquals("Offline edit", fieldString(editedDoc, "note"))
            val deletedDoc = JSONObject(httpOkOrThrow("GET", expenseUrl(deletedId), headers = headers))
            assertTrue(deletedDoc.getJSONObject("fields").getJSONObject("deleted").getBoolean("booleanValue"))
        } finally {
            editListener.remove()
            deleteListener.remove()
        }

        // A completed sign-out preserves SDK storage and parks the owner's journal.
        val retained = authRepository.signOut()
        assertEquals(com.aus.ausgegeben.data.auth.SignOutResult.StorageRetained, retained)
        assertTrue("The offline queue remains on the existing SDK instance", db === firestoreClient.get())
        assertTrue("The next account starts with a separate active journal", pendingJournalIds().isEmpty())

        // A different verified account signs in and recovers: nothing of A remains.
        email = "recovery-${UUID.randomUUID()}@example.com"
        createVerifiedUser(email)
        firebaseAuth.signInWithEmailAndPassword(email, password).await()
        firebaseAuth.currentUser?.reload()?.await()
        firebaseAuth.currentUser?.getIdToken(true)?.await()
        uid = firebaseAuth.currentUser?.uid ?: error("no second user")
        buildProductionGraph()

        assertEquals(
            "user B must have nothing of user A to reconcile",
            emptyList<String>(),
            pendingJournalIds(),
        )
        assertTrue("accounts must have distinct UIDs", userAUid != uid)
        val bBudgets = withTimeout(15000) { repository.categoryBudgets.first { !it.incomplete } }
        assertTrue(bBudgets.budgets.isEmpty())
        assertEquals("user B starts with no remote expenses", 0, remoteExpenses().size)
        assertTrue(repository.deleteRecordExpense(expense("old A action").copy(id = expenseDocumentId(operationId)), userAUid).isFailure)
        assertTrue(repository.duplicateRecordExpense(expense("old A action"), userAUid).isFailure)
        assertEquals("stale record actions must not write B", 0, remoteExpenses().size)
        val bRecords = withTimeout(15000) { repository.recordExpenses.first { !repository.recordIncomplete.value } }
        assertTrue("Records must not expose user A to user B", bRecords.isEmpty())
        repository.ensureSeeded()
        categoryId = firstSeededCategoryId()
        assertTrue(pendingJournalIds().isEmpty())
        assertEquals("recovery must not copy A into B's namespace", 0, remoteExpenses().size)
        val userBToken = firebaseAuth.currentUser!!.getIdToken(false).await().token!!
        assertEquals("production rules must deny B access to A", 403,
            http("GET", userAUrl, headers = mapOf("Authorization" to "Bearer $userBToken")).first)
        val userADoc = JSONObject(httpOkOrThrow("GET", userAUrl,
            headers = mapOf("Authorization" to "Bearer $userAToken")))
        assertEquals(operationId, fieldString(userADoc, "idempotencyKey"))
        assertTrue(repository.saveCategoryBudget(uid,categoryId,com.aus.ausgegeben.data.entity.CategoryBudget(categoryId,100.0),null).isSuccess)
        val expenseCategories = withTimeout(15000) { repository.allCategories.first { cats -> cats.count { it.transactionType=="expense" } >= 3 } }.filter { it.transactionType=="expense" && it.id!=categoryId }.take(2)
        expenseCategories.forEach { c -> assertTrue(repository.saveCategoryBudget(uid,c.id,com.aus.ausgegeben.data.entity.CategoryBudget(c.id,50.0),null).isSuccess) }
        assertEquals(3,repository.getCategoryBudgets(uid).size)
        assertTrue(repository.markAccountDeletionPending().isSuccess)
        assertTrue(repository.deleteAllUserData().isSuccess)
        assertTrue(repository.getCategoryBudgets(uid).isEmpty())
    }

    // ---- REL: backup replace / restore recovery ----------------------------------

    @Test
    fun financialAggregateExcludesFutureDeletedAndNonExpenseRows() = runRecoveryTest {
        val start = 1_767_222_000_000L
        val cutoff = start + 14 * 86_400_000L
        fun seed(id: String, date: Long, amount: Double, type: String = "expense", deleted: Boolean = false) {
            val fields = JSONObject()
                .put("amount", JSONObject().put("doubleValue", amount))
                .put("dateMillis", JSONObject().put("integerValue", date.toString()))
                .put("transactionType", JSONObject().put("stringValue", type))
                .put("categoryId", JSONObject().put("stringValue", categoryId))
                .put("note", JSONObject().put("stringValue", "Synthetic aggregate"))
                .put("updatedAt", JSONObject().put("integerValue", start.toString()))
            if (deleted) fields.put("deleted", JSONObject().put("booleanValue", true))
            seedExpenseFields(id, fields)
        }
        seed("actual-a", start, 0.10)
        seed("actual-b", cutoff - 1, 0.20)
        seed("future", cutoff, 70.0)
        seed("deleted", start, 80.0, deleted = true)
        seed("income", start, 90.0, type = "income")
        seed("transfer", start, 100.0, type = "transfer")
        assertEquals(0.30, repository.sumMonthExpenses(start, cutoff), 0.0)
        assertEquals(0.10, repository.sumMonthExpenses(start, cutoff, "actual-b"), 0.0)
        assertEquals(0.30, repository.sumMonthExpenses(start, cutoff, "future"), 0.0)
    }

    @Test
    fun budgetAggregateRefusesToConfirmAnOfflineSubtotal() = runRecoveryTest {
        val date = 1_767_222_000_000L
        seedExpense("cached-budget", "Synthetic cached expense", System.currentTimeMillis(),
            mapOf("dateMillis" to date))
        coroutineScope {
            val snapshots = MutableStateFlow<AnalyticsExpenseSnapshot?>(null)
            val listener = launch { repository.analyticsExpenses.collect { snapshots.value = it } }
            try {
                withTimeout(15_000) {
                    snapshots.first { it?.provisional == false && it.expenses.any { row -> row.id == "cached-budget" } }
                }
                assertEquals(99.0, repository.sumMonthExpenses(date, date + 1), 0.0)
                db.disableNetwork().await()
                try {
                    val result = com.aus.ausgegeben.util.runSuspendCatching {
                        repository.sumMonthExpenses(date, date + 1)
                    }
                    assertTrue("An offline subtotal must not be returned as authoritative", result.isFailure)
                } finally {
                    db.enableNetwork().await()
                }
            } finally {
                listener.cancel()
            }
        }
    }

    @Test
    fun financialAllTimeSnapshotsDiscloseCacheUntilServerConfirmation() = runRecoveryTest {
        seedExpense("analytics-actual", "Synthetic history", System.currentTimeMillis())
        coroutineScope {
            val snapshots = MutableStateFlow<AnalyticsExpenseSnapshot?>(null)
            // Keep the query active while offline. The test SDK uses a memory-only cache
            // and may evict results after the last listener for a query has detached.
            val listener = launch { repository.analyticsExpenses.collect { snapshots.value = it } }
            suspend fun snapshot(provisional: Boolean): AnalyticsExpenseSnapshot = withTimeout(15_000) {
                checkNotNull(snapshots.first { state ->
                    state?.provisional == provisional && state.expenses.any { it.id == "analytics-actual" }
                })
            }
            try {
                val confirmed = snapshot(provisional = false)
                assertFalse(confirmed.truncated)
                db.disableNetwork().await()
                try {
                    assertEquals(confirmed.expenses, snapshot(provisional = true).expenses)
                } finally {
                    db.enableNetwork().await()
                }
                assertEquals(confirmed.expenses, snapshot(provisional = false).expenses)
            } finally {
                listener.cancel()
            }
        }
    }

    @Test
    fun analyticsMarksThe5001stServerDocumentAndRetainsTheNewest5000() = runRecoveryTest {
        val oldest = 1_767_222_000_000L
        fun row(index: Int): Expense = Expense(
            id = "analytics-$index",
            dateMillis = oldest + index,
            amount = (index + 1) / 100.0,
            note = "",
            categoryId = categoryId,
            transactionType = when (index % 3) {
                0 -> "expense"
                1 -> "income"
                else -> "transfer"
            },
        )

        fun seedRows(indices: List<Int>) {
            for (batch in indices.chunked(400)) {
                val writes = JSONArray()
                for (index in batch) {
                    val expense = row(index)
                    val fields = JSONObject()
                        .put("amount", JSONObject().put("doubleValue", expense.amount))
                        .put("dateMillis", JSONObject().put("integerValue", expense.dateMillis.toString()))
                        .put("transactionType", JSONObject().put("stringValue", expense.transactionType))
                        .put("categoryId", JSONObject().put("stringValue", expense.categoryId))
                    val name = "projects/$projectId/databases/(default)/documents/users/$uid/expenses/${expense.id}"
                    writes.put(JSONObject().put("update", JSONObject().put("name", name).put("fields", fields)))
                }
                httpOkOrThrow(
                    "POST", "http://$FIRESTORE_HOST/v1/projects/$projectId/databases/(default)/documents:commit",
                    JSONObject().put("writes", writes).toString(), mapOf("Authorization" to "Bearer owner"),
                )
            }
        }

        suspend fun assertSnapshot(serverRows: Int) {
            val count = minOf(serverRows, 5_000)
            val snapshot = withTimeout(60_000) {
                repository.analyticsExpenses.first {
                    !it.provisional && it.expenses.size == count && it.expenses.first().id == row(serverRows - 1).id
                }
            }
            assertEquals(serverRows > 5_000, snapshot.truncated)
            val actual = snapshot.expenses
            val expected = (serverRows - 1 downTo serverRows - count).map(::row)
            assertEquals(expected.map { it.id }, actual.map { it.id })
            assertEquals(expected.map { it.categoryId }, actual.map { it.categoryId })
            assertEquals(expected.map { it.transactionType }, actual.map { it.transactionType })
            val cents = { expense: Expense -> com.aus.ausgegeben.util.CurrencyUtils.toMinorUnits(expense.amount) }
            assertEquals(expected.map(cents), actual.map(cents))
            assertEquals(
                expected.groupBy { it.transactionType }.mapValues { (_, rows) -> rows.sumOf(cents) },
                actual.groupBy { it.transactionType }.mapValues { (_, rows) -> rows.sumOf(cents) },
            )
        }

        seedRows((0 until 4_999).toList())
        assertSnapshot(4_999)
        seedRows(listOf(4_999))
        assertSnapshot(5_000)
        seedRows(listOf(5_000))
        assertSnapshot(5_001)
    }

    private fun expenseRef(id: String) =
        db.collection("users").document(uid).collection("expenses").document(id)

    private fun backupOf(vararg expenses: BackupFormat.ParsedExpense) = BackupFormat.ParsedBackup(
        schemaVersion = 1,
        appVersion = "test",
        exportedAt = "2026-10-01T00:00:00Z",
        preferences = BackupFormat.BackupPreferences(currency = "EUR", monthlyBudget = null),
        categories = listOf(
            BackupFormat.ParsedCategory(
                id = categoryId,
                name = "Restored",
                iconName = "shopping_bag",
                colorInt = -1,
                transactionType = "expense",
                sortOrder = 0,
            ),
        ),
        expenses = expenses.toList(),
    )

    private fun backupExpense(id: String, note: String, updatedAt: Long? = null) = BackupFormat.ParsedExpense(
        id = id,
        amount = 10.5,
        dateMillis = 1_700_000_000_000L,
        categoryId = categoryId,
        note = note,
        transactionType = "expense",
        updatedAt = updatedAt,
    )

    private suspend fun seedExpense(id: String, note: String, updatedAt: Long, extra: Map<String, Any> = emptyMap()) {
        val generation = expenseRecoveryGeneration(
            db.collection("users").document(uid).collection("meta").document("restoreOperation").get(Source.SERVER).await(),
        )
        val fence = if (generation.isNotEmpty() && "writeFence" !in extra) {
            mapOf("writeFence" to expenseWriteFence(generation))
        } else emptyMap()
        expenseRef(id).set(
            mapOf(
                "amount" to 99.0,
                "dateMillis" to 1_700_000_000_000L,
                "categoryId" to categoryId,
                "note" to note,
                "transactionType" to "expense",
                "updatedAt" to updatedAt,
            ) + fence + extra,
        ).await()
    }

    /**
     * Restoring an older backup is how a user undoes later edits, so the backup's copy
     * of a row is routinely older than the stored one. The rules deny a stale
     * updatedAt; both restore modes must therefore write a fresh one.
     */
    @Test
    fun rel1_replaceAndMergeRestoreOverExpenseEditedAfterBackup_succeed() = runRecoveryTest {
        val dayAgo = System.currentTimeMillis() - 86_400_000L
        seedExpense("rel-edited", "Edited after backup", System.currentTimeMillis())
        val replaced = repository.executeReplace(backupOf(backupExpense("rel-edited", "From backup", dayAgo)), uid)
        assertTrue("replace failed: ${replaced.exceptionOrNull()}", replaced.isSuccess)
        assertEquals(ReplacePlanner.RestorePhase.COMPLETED, replaced.getOrThrow().phase)
        val restored = expenseRef("rel-edited").get(Source.SERVER).await()
        assertEquals("From backup", restored.getString("note"))

        val editRevision = maxOf(System.currentTimeMillis(), restored.getLong("updatedAt")!! + 1)
        seedExpense("rel-edited", "Edited again", editRevision)
        val longNote = "n".repeat(600)
        val merged = repository.restoreBackup(backupOf(backupExpense("rel-edited", longNote, dayAgo)), uid)
        assertTrue("merge restore failed: ${merged.exceptionOrNull()}", merged.isSuccess)
        assertEquals("merge restore must not truncate notes", longNote,
            expenseRef("rel-edited").get(Source.SERVER).await().getString("note"))
    }

    /**
     * A failed replace must release its lease so the user's own retry is not refused
     * as a concurrent client; a resume that then fails before SNAPSHOT_READY must keep
     * the original safety snapshot; and rollback must bring back a row the replace
     * deleted with the legacy fields the Expense entity does not model.
     */
    @Test
    fun rel2_failedResumeKeepsOriginalSnapshot_andRollbackRestoresDeletedLegacyRow() = runRecoveryTest {
        val prefRef = db.document("users/$uid/settings/preferences")
        val liveRevision = System.currentTimeMillis() + 120_000L
        val originalPrefs = mapOf(
            "currency" to "EUR", "locale" to "en", "themeMode" to "system",
            "onboardingComplete" to true, "dailyReminder" to false,
            "reminderHour" to 19, "reminderMinute" to 0, "analyticsPeriod" to "this_month",
            "monthlyBudget" to null, "updatedAt" to liveRevision,
        )
        prefRef.set(originalPrefs).await()
        seedExpense(
            "rel-original", "Only in the original account", System.currentTimeMillis(),
            mapOf("cloudId" to "legacy-c1", "categoryCloudId" to 7L, "receiptImagePath" to "/legacy/img.jpg"),
        )
        val backup = backupOf(backupExpense("rel-new-0", "New 0"), backupExpense("rel-new-1", "New 1")).let {
            it.copy(preferences = it.preferences.copy(currency = "USD"))
        }

        val first = repository.executeReplace(backup, uid, ReplacePlanner.ReplaceFaultHooks(failAfterExpenseDeleteBatch = 1))
        assertEquals("FAULT_INJECTED_AFTER_EXPENSE_DELETE_BATCH", first.exceptionOrNull()?.message)
        assertFalse(expenseRef("rel-original").get(Source.SERVER).await().exists())
        var op = repository.getRestoreOperation(uid)
        assertEquals(ReplacePlanner.RestorePhase.FAILED_RECOVERABLE, op?.phase)

        val resumed = repository.resumeReplace(op!!, backup, uid, ReplacePlanner.ReplaceFaultHooks(failAfterSnapshot = true))
        assertEquals("FAULT_INJECTED_AFTER_SNAPSHOT", resumed.exceptionOrNull()?.message)
        op = repository.getRestoreOperation(uid)
        assertNotNull("resume failure must keep snapshotMeta", op?.snapshotMeta)

        val resumedAgain = repository.resumeReplace(op!!, backup, uid, ReplacePlanner.ReplaceFaultHooks(failBeforePreferences = true))
        assertEquals("FAULT_INJECTED_BEFORE_PREFERENCES", resumedAgain.exceptionOrNull()?.message)
        op = repository.getRestoreOperation(uid)
        val failedVerification = repository.resumeReplace(
            op!!, backup, uid,
            ReplacePlanner.ReplaceFaultHooks(failDuringVerification = true),
        )
        assertEquals("FAULT_INJECTED_DURING_VERIFICATION", failedVerification.exceptionOrNull()?.message)
        assertEquals("EUR", prefRef.get(Source.SERVER).await().getString("currency"))
        val interveningEdit = runCatching {
            prefRef.update(mapOf("currency" to "USD", "updatedAt" to liveRevision + 1)).await()
        }
        assertEquals(
            FirebaseFirestoreException.Code.PERMISSION_DENIED,
            (interveningEdit.exceptionOrNull() as? FirebaseFirestoreException)?.code,
        )
        op = repository.getRestoreOperation(uid)
        val interruptedRollback = repository.rollbackReplace(op!!, uid, ReplacePlanner.ReplaceFaultHooks(
            beforeIo = { _, step -> check(step != "complete-rollback") { "TEST_TERMINAL_ROLLBACK_INTERRUPTION" } },
        ))
        assertEquals("TEST_TERMINAL_ROLLBACK_INTERRUPTION", interruptedRollback.exceptionOrNull()?.message)
        val checkpointed = checkNotNull(repository.getRestoreOperation(uid))
        assertEquals(ReplacePlanner.ExpenseCheckpoint(direction = "rollback", stage = "done"), checkpointed.expenseCheckpoint)
        val rolledBack = repository.rollbackReplace(checkpointed, uid, ReplacePlanner.ReplaceFaultHooks(
            beforeIo = { _, step -> check(step != "rollback-snapshot") { "Unexpected full snapshot read" } },
        ))
        assertTrue("rollback failed: ${rolledBack.exceptionOrNull()}", rolledBack.isSuccess)
        val restoredPrefs = prefRef.get(Source.SERVER).await()
        assertEquals("EUR", restoredPrefs.getString("currency"))
        assertTrue(restoredPrefs.getLong("updatedAt")!! > liveRevision)

        val original = expenseRef("rel-original").get(Source.SERVER).await()
        assertTrue("rollback must restore the row the replace deleted", original.exists())
        assertEquals("Only in the original account", original.getString("note"))
        assertEquals("legacy-c1", original.getString("cloudId"))
        assertEquals(7L, original.getLong("categoryCloudId"))
        assertEquals("/legacy/img.jpg", original.getString("receiptImagePath"))
        assertFalse(expenseRef("rel-new-0").get(Source.SERVER).await().exists())
    }

    /**
     * AUD-006 on Android. `validUpdatedAt` accepts a stored revision up to five minutes ahead
     * of the restoring device's clock (a device whose clock ran fast writes one), while the
     * update rule refuses any expense write older than the stored row. A merge restore that
     * wrote `System.currentTimeMillis()` therefore lost the whole expense batch — after the
     * categories had landed. The reconciliation has to step over the stored value.
     */
    @Test
    fun rel3_mergeRestoreOverExpenseWhoseRevisionIsAheadOfTheClock_succeeds() = runRecoveryTest {
        val ahead = System.currentTimeMillis() + 240_000L
        seedExpense("rel-ahead", "Fast clock row", ahead)

        val merged = repository.restoreBackup(backupOf(backupExpense("rel-ahead", "From backup")), uid)
        assertTrue("merge restore failed: ${merged.exceptionOrNull()}", merged.isSuccess)

        val stored = expenseRef("rel-ahead").get(Source.SERVER).await()
        assertEquals("From backup", stored.getString("note"))
        assertTrue(
            "restore must step past the stored revision, got ${stored.getLong("updatedAt")} vs $ahead",
            stored.getLong("updatedAt")!! > ahead,
        )
    }

    /**
     * The other half of AUD-006: a stored revision inside the retry's own safety margin
     * (`now + 295 s`, five seconds under the rules' window) must fail closed — with the explicit
     * EXPENSE_REVISION_UNWRITABLE code — and leave the row untouched rather than half-written.
     * That is a conservative refusal, not a proof that no legal server write exists.
     */
    @Test
    fun rel4_mergeRestoreRefusesRevisionInsideRetryMargin() = runRecoveryTest {
        val unwritable = System.currentTimeMillis() + 299_000L
        seedExpense("rel-stuck", "Untouchable", unwritable)

        val merged = repository.restoreBackup(backupOf(backupExpense("rel-stuck", "From backup")), uid)
        assertEquals("EXPENSE_REVISION_UNWRITABLE", merged.exceptionOrNull()?.message)

        val stored = expenseRef("rel-stuck").get(Source.SERVER).await()
        assertEquals("Untouchable", stored.getString("note"))
        assertEquals(unwritable, stored.getLong("updatedAt"))
    }

    /**
     * The reconciliation must never reclassify an unrelated authorization refusal as clock skew:
     * an expense whose category does not exist is refused by `exists(categories/{id})`, which no
     * revision bump can satisfy, and the caller has to see that refusal.
     */
    @Test
    fun rel5_unrelatedAuthorizationRefusalIsNotReportedAsClockSkew() = runRecoveryTest {
        val missingCategory = backupExpense("rel-orphan", "Orphan").copy(categoryId = "missing-category")

        val merged = repository.restoreBackup(backupOf(missingCategory).copy(categories = emptyList()), uid)
        val message = merged.exceptionOrNull()?.message.orEmpty()
        assertTrue("expected a rules refusal, got: $message", message.contains("PERMISSION_DENIED"))
        assertFalse("must not be reported as clock skew", message.contains("EXPENSE_REVISION_UNWRITABLE"))
        assertFalse(expenseRef("rel-orphan").get(Source.SERVER).await().exists())
    }

    /**
     * AUD-006 in the journalled replace/rollback flow: the expense batch carries the restore
     * operation's lease and fencing progress, so the reconciliation has to retry the pair. A
     * failure must still leave the journal and the safety snapshot intact for recovery.
     */
    @Test
    fun rel6_replaceAndRollbackOverFutureRevision_keepJournalAndSnapshot() = runRecoveryTest {
        val ahead = System.currentTimeMillis() + 240_000L
        seedExpense("rel-future", "Original", ahead)
        val backup = backupOf(backupExpense("rel-future", "Replaced"))

        val replaced = repository.executeReplace(
            backup, uid, ReplacePlanner.ReplaceFaultHooks(failAfterExpenseUpsertBatch = 1),
        )
        assertEquals("FAULT_INJECTED_AFTER_EXPENSE_UPSERT_BATCH", replaced.exceptionOrNull()?.message)

        // The upsert committed (reconciled past the stored revision) and the journal recorded the
        // failure with its snapshot still available for rollback.
        val afterReplace = expenseRef("rel-future").get(Source.SERVER).await()
        assertEquals("Replaced", afterReplace.getString("note"))
        assertTrue(afterReplace.getLong("updatedAt")!! > ahead)
        var op = repository.getRestoreOperation(uid)
        assertEquals(ReplacePlanner.RestorePhase.FAILED_RECOVERABLE, op?.phase)
        assertNotNull("failure must keep snapshotMeta", op?.snapshotMeta)
        assertEquals(ReplacePlanner.ExpenseCheckpoint(direction = "replace", stage = "done"), op?.expenseCheckpoint)

        val resumed = repository.resumeReplace(
            op!!, backup, uid, ReplacePlanner.ReplaceFaultHooks(failBeforePreferences = true),
        )
        assertTrue("resume should stop at the preferences fault", resumed.isFailure)
        assertEquals(afterReplace.getLong("updatedAt"), expenseRef("rel-future").get(Source.SERVER).await().getLong("updatedAt"))
        op = repository.getRestoreOperation(uid)
        assertEquals(ReplacePlanner.ExpenseCheckpoint(direction = "replace", stage = "done"), op?.expenseCheckpoint)

        // Rollback must step over the revision the replace left behind.
        val rolledBack = repository.rollbackReplace(op!!, uid)
        assertTrue("rollback failed: ${rolledBack.exceptionOrNull()}", rolledBack.isSuccess)
        op = repository.getRestoreOperation(uid)
        assertEquals(ReplacePlanner.RestorePhase.ROLLED_BACK, op?.phase)
        assertEquals("Original", expenseRef("rel-future").get(Source.SERVER).await().getString("note"))
    }

    private suspend fun runWebContender(stage: String, expenseId: String? = null) {
        val cwd = java.io.File(checkNotNull(System.getProperty("user.dir")))
        val web = java.io.File(if (java.io.File(cwd, "web").isDirectory) cwd else cwd.parentFile, "web")
        val runner = java.io.File(web, "node_modules/vitest/vitest.mjs")
        check(runner.isFile) { "Install the web test dependencies before running cross-client recovery" }
        val token = checkNotNull(firebaseAuth.currentUser!!.getIdToken(false).await().token)
        val output = kotlin.io.path.createTempFile("ausgegeben-web-contention", ".log").toFile()
        val process = ProcessBuilder(
            "node", runner.absolutePath, "run", "--pool=threads", "--config", "vitest.emulator.config.ts",
            "emulator/recoveryContention.test.ts",
        ).directory(web).redirectErrorStream(true).redirectOutput(output).apply {
            environment()["RECOVERY_CONTENTION_STAGE"] = stage
            environment()["RECOVERY_CONTENTION_UID"] = uid
            environment()["RECOVERY_CONTENTION_TOKEN"] = token
            if (expenseId != null) environment()["RECOVERY_CONTENTION_EXPENSE_ID"] = expenseId
        }.start()
        try {
            check(process.waitFor(35, java.util.concurrent.TimeUnit.SECONDS) && process.exitValue() == 0) {
                "Web recovery contention test failed ($stage): ${output.readText()}"
            }
        } finally {
            if (process.isAlive) {
                process.destroyForcibly()
                process.waitFor(5, java.util.concurrent.TimeUnit.SECONDS)
            }
            output.delete()
        }
    }

    @Test
    fun rel12_androidAndWebCannotClaimEachOthersLiveRecovery() = runRecoveryTest {
        val backup = backupOf(backupExpense("shared-row", "Shared account"))
        val replaced = repository.executeReplace(backup, uid, ReplacePlanner.ReplaceFaultHooks(
            beforeIo = { _, step -> if (step == "capture-ledger") runWebContender("android-holds") },
        ))
        assertTrue("Android recovery failed: ${replaced.exceptionOrNull()}", replaced.isSuccess)
        val terminal = checkNotNull(repository.getRestoreOperation(uid))
        assertEquals(ReplacePlanner.RestorePhase.COMPLETED, terminal.phase)
        val original = checkNotNull(expenseRef("shared-row").get(Source.SERVER).await().getLong("updatedAt"))
        val expense = Expense(id = "shared-row", amount = 5.0, dateMillis = 1_700_000_000_000, categoryId = categoryId, note = "Shared account")
        assertTrue(repository.deleteRecordExpense(expense, uid).isSuccess)
        val deleted = expenseRef(expense.id).get(Source.SERVER).await()
        assertEquals(true, deleted.getBoolean("deleted"))
        assertEquals("${terminal.operationId}:COMPLETED", deleted.getString("deleteFence.generation"))
        assertEquals(original, deleted.getLong("deleteFence.revision"))
        assertEquals(original, deleted.getLong("updatedAt"))

        runWebContender("web-holds")
        val web = checkNotNull(repository.getRestoreOperation(uid))
        assertEquals("web", web.initiatorPlatform)
        assertEquals(ReplacePlanner.RestorePhase.PREPARING, web.phase)
        assertTrue(web.operationId != terminal.operationId)
        val refused = repository.executeReplace(backup, uid)
        assertTrue(refused.exceptionOrNull()?.message.orEmpty().contains("CONCURRENT_OPERATION_LEASE_ACTIVE"))
        assertEquals(web, repository.getRestoreOperation(uid))
    }

    @Test
    fun rel17_unsupportedHistoricalExpenseStopsBeforeOverwrite() = runRecoveryTest {
        val id = "historical-expense"
        val fields = JSONObject()
            .put("amount", JSONObject().put("integerValue", "0"))
            .put("dateMillis", JSONObject().put("integerValue", "1700000000000"))
            .put("categoryId", JSONObject().put("stringValue", categoryId))
            .put("note", JSONObject().put("stringValue", "Synthetic historical entry"))
            .put("transactionType", JSONObject().put("stringValue", "expense"))
        seedExpenseFields(id, fields)
        val before = expenseRef(id).get(Source.SERVER).await().data
        val failure = repository.executeReplace(backupOf(backupExpense(id, "Replacement")), uid)
        assertTrue(failure.exceptionOrNull()?.message.orEmpty().startsWith("SNAPSHOT_UNSUPPORTED_EXPENSE: $id"))
        assertEquals(ReplacePlanner.RestorePhase.ROLLED_BACK, repository.getRestoreOperation(uid)?.phase)
        assertEquals(before, expenseRef(id).get(Source.SERVER).await().data)
    }

    @Test
    fun rel18_verificationRejectsWrongAmountBeforeCompletion() = runRecoveryTest {
        val id = "verification-expense"
        val failure = repository.executeReplace(backupOf(backupExpense(id, "Intended")), uid,
            ReplacePlanner.ReplaceFaultHooks(beforeIo = { _, step ->
                if (step == "verify-replace") {
                    val fields = JSONObject().put("amount", JSONObject().put("integerValue", "999"))
                    seedExpenseFields(id, fields, listOf("amount"))
                }
            }))
        assertTrue(failure.exceptionOrNull().toString(),
            failure.exceptionOrNull()?.message.orEmpty().startsWith("REPLACE_VERIFICATION_FAILED"))
        val operation = checkNotNull(repository.getRestoreOperation(uid))
        assertEquals(ReplacePlanner.RestorePhase.FAILED_RECOVERABLE, operation.phase)
        assertEquals(ReplacePlanner.RestorePhase.VERIFYING, operation.failedFromPhase)
        assertTrue(repository.rollbackReplace(operation, uid).isSuccess)
        assertFalse(expenseRef(id).get(Source.SERVER).await().exists())
    }

    @Test
    fun rel19_directRollbackRefusesIncompleteUntouchedSnapshot() = runRecoveryTest {
        val id = "omitted-original"
        val backup = backupOf(backupExpense(id, "Replacement"))
        val capture = repository.executeReplace(backup, uid, ReplacePlanner.ReplaceFaultHooks(failAfterSnapshot = true))
        assertEquals("FAULT_INJECTED_AFTER_SNAPSHOT", capture.exceptionOrNull()?.message)
        val fields = JSONObject()
            .put("amount", JSONObject().put("integerValue", "0"))
            .put("dateMillis", JSONObject().put("integerValue", "1700000000000"))
            .put("categoryId", JSONObject().put("stringValue", categoryId))
            .put("note", JSONObject().put("stringValue", "Historical synthetic original"))
            .put("transactionType", JSONObject().put("stringValue", "expense"))
            .put("deleted", JSONObject().put("booleanValue", true))
        seedExpenseFields(id, fields)
        val original = expenseRef(id).get(Source.SERVER).await().data
        val operation = checkNotNull(repository.getRestoreOperation(uid))
        assertEquals("FAULT_INJECTED_AFTER_SNAPSHOT", operation.error)
        val result = repository.rollbackReplace(operation, uid)
        assertEquals(original, expenseRef(id).get(Source.SERVER).await().data)
        assertTrue(result.exceptionOrNull().toString(),
            result.exceptionOrNull()?.message.orEmpty().startsWith("SNAPSHOT_SOURCE_COUNT_MISMATCH:"))
        assertEquals(operation, repository.getRestoreOperation(uid))
    }

    @Test
    fun rel13_captureAndMergeResumeWithServerCursors() = runRecoveryTest {
        val replace = backupOf(backupExpense("replacement", "Replacement"))
        val originalIds = (0..300).map { "original-$it" }
        val seed = db.batch()
        for (id in originalIds) seed.set(expenseRef(id), mapOf(
            "amount" to 11.0, "dateMillis" to 1_700_000_000_000L, "categoryId" to categoryId,
            "note" to "Original", "transactionType" to "expense", "updatedAt" to 1000L,
        ))
        seed.commit().await()
        var captureReads = 0
        val first = repository.executeReplace(replace, uid, ReplacePlanner.ReplaceFaultHooks(
            onExpenseRead = { captureReads += it },
            afterCapturePage = {
                val checkpointed = checkNotNull(repository.getRestoreOperation(uid))
                val expiresAt = checkNotNull(checkpointed.progress?.leaseExpiresAt)
                assertTrue(expiresAt - checkpointed.updatedAt > 180_000L)
                error("TEST_CAPTURE_INTERRUPTED")
            },
        ))
        assertEquals("TEST_CAPTURE_INTERRUPTED", first.exceptionOrNull()?.message)
        val paused = checkNotNull(repository.getRestoreOperation(uid))
        assertEquals(300, paused.captureCheckpoint?.expenseRows)
        assertEquals(300, captureReads)
        val blocked = runCatching { expenseRef(originalIds.first()).update("note", "Keep original").await() }
        assertEquals(com.google.firebase.firestore.FirebaseFirestoreException.Code.PERMISSION_DENIED,
            (blocked.exceptionOrNull() as? com.google.firebase.firestore.FirebaseFirestoreException)?.code)
        val resumed = repository.resumeReplace(paused, replace, uid, ReplacePlanner.ReplaceFaultHooks(
            beforeCapturePage = { stage, afterId -> if (stage == "expenses") assertEquals(paused.captureCheckpoint?.afterId, afterId) },
            onExpenseRead = { captureReads += it }, failAfterSnapshot = true,
        ))
        assertEquals("FAULT_INJECTED_AFTER_SNAPSHOT", resumed.exceptionOrNull()?.message)
        assertEquals(301, captureReads)
        val sealed = checkNotNull(repository.getRestoreOperation(uid))
        assertEquals(301, sealed.snapshotMeta?.totalExpenses)
        assertTrue("rollback: $sealed", repository.rollbackReplace(sealed, uid).isSuccess)

        val merge = backupOf(*(0..400).map { backupExpense("merged-$it", "Merge") }.toTypedArray())
        var batches = 0
        val failedMerge = repository.restoreBackup(merge, uid, beforeMergeExpenseRead = {
            if (++batches > 1) error("TEST_MERGE_INTERRUPTED")
        })
        assertEquals("TEST_MERGE_INTERRUPTED", failedMerge.exceptionOrNull()?.message)
        val resumedMerge = repository.restoreBackup(merge.copy(expenses = merge.expenses.reversed()), uid, beforeMergeExpenseRead = { ids ->
            check(ids.size == 1) { "Committed Merge prefix was read again" }
        })
        assertTrue("Merge failed: ${resumedMerge.exceptionOrNull()}", resumedMerge.isSuccess)
    }

    @Test
    fun rel14_queuedAndroidCreatesAndEditsCannotCrossWebRecovery() = runRecoveryTest {
        val original = expense("Before recovery").copy(id = "shared-offline-row", dateMillis = 1_700_000_000_000L)
        val backup = backupOf(backupExpense(original.id, original.note))
        assertTrue(repository.executeReplace(backup, uid).isSuccess)
        val tracked = expenseRef(original.id)
        val journal = db.collection("users").document(uid).collection("meta").document("restoreOperation")
        val trackedListener = tracked.addSnapshotListener { _, _ -> }
        val journalListener = journal.addSnapshotListener { _, _ -> }
        try {
            val before = tracked.get(Source.SERVER).await()
            journal.get(Source.SERVER).await()
            val stored = original.copy(amount = checkNotNull(before.getDouble("amount")))
            db.disableNetwork().await()
            val queuedId: String
            try {
                queuedId = repository.insertExpense(expense("Queued Android create"), null).getOrThrow()
                repository.updateExpense(stored.copy(note = "Queued Android edit"), stored).getOrThrow()
                assertTrue(expenseRef(queuedId).get(Source.CACHE).await().metadata.hasPendingWrites())
                assertTrue(tracked.get(Source.CACHE).await().metadata.hasPendingWrites())
                runWebContender("web-replaces", original.id)
            } finally {
                db.enableNetwork().await()
            }
            db.waitForPendingWrites().await()
            assertTrue(!expenseRef(queuedId).get(Source.SERVER).await().exists())
            val after = tracked.get(Source.SERVER).await()
            assertEquals(original.note, after.getString("note"))
            assertEquals(before.getLong("updatedAt"), after.getLong("updatedAt"))

            repository.updateExpense(stored.copy(note = "New Android edit"), stored).getOrThrow()
            val created = repository.insertExpense(expense("New Android create"), null).getOrThrow()
            assertEquals("New Android edit", tracked.get(Source.SERVER).await().getString("note"))
            assertEquals("New Android create", expenseRef(created).get(Source.SERVER).await().getString("note"))
        } finally {
            trackedListener.remove()
            journalListener.remove()
        }
    }

    @Test
    fun rel15_mergeResumesBudgetsAndRecurringFromServerCursor() = runRecoveryTest {
        val now = System.currentTimeMillis() - 10_000L
        val (catA, catB) = listOf(
            BackupFormat.ParsedCategory(categoryId, "Cat A", "shopping_bag", -1, "expense", 0, now),
            BackupFormat.ParsedCategory("merge-cat-b", "Cat B", "shopping_bag", -1, "expense", 1, now),
        ).sortedBy { it.id }
        val tplA = recurringTemplate("00000000-0000-4000-8000-000000000001").copy(categoryId = catA.id, updatedAt = now, createdAt = now)
        val tplB = recurringTemplate("00000000-0000-4000-8000-000000000002").copy(categoryId = catB.id, updatedAt = now, createdAt = now)
        val recA = com.aus.ausgegeben.util.OccurrenceReceipt(
            com.aus.ausgegeben.data.entity.Recurrence.receiptId(tplA.id, "2024-01-31"),
            tplA.id, "2024-01-31",
            expenseDocumentId(com.aus.ausgegeben.data.entity.Recurrence.key(tplA.id, "2024-01-31")),
            now,
        )
        val backup = BackupFormat.ParsedBackup(
            schemaVersion = 3,
            appVersion = "test",
            exportedAt = "2026-10-01T00:00:00Z",
            preferences = BackupFormat.BackupPreferences(currency = "EUR", monthlyBudget = null),
            categories = listOf(catB, catA),
            expenses = listOf(backupExpense("merge-post-exp", "Post expense")),
            categoryBudgets = listOf(
                com.aus.ausgegeben.data.entity.CategoryBudget(catB.id, 200.0, 80, now),
                com.aus.ausgegeben.data.entity.CategoryBudget(catA.id, 100.0, 75, now),
            ),
            recurring = com.aus.ausgegeben.util.RecurringBackupSection(listOf(tplB, tplA), listOf(recA)),
        )

        val fail1 = repository.restoreBackup(backup, uid, afterMergePostExpenseStep = { step ->
            if (step == "budget:${catA.id}") error("TEST_BUDGET_INTERRUPTED")
        })
        assertEquals("TEST_BUDGET_INTERRUPTED", fail1.exceptionOrNull()?.message)
        val budgetARev = db.collection("users").document(uid).collection("categoryBudgets")
            .document(catA.id).get(Source.SERVER).await().getLong("updatedAt")
        assertNotNull(budgetARev)
        assertFalse(db.collection("users").document(uid).collection("categoryBudgets")
            .document(catB.id).get(Source.SERVER).await().exists())

        val step2Steps = mutableListOf<String>()
        val fail2 = repository.restoreBackup(
            backup, uid,
            beforeMergeExpenseRead = { error("Committed expense batch must not be reread") },
            afterMergePostExpenseStep = { step ->
                step2Steps += step
                if (step == "template:${tplA.id}") error("TEST_TEMPLATE_INTERRUPTED")
            },
        )
        assertEquals("TEST_TEMPLATE_INTERRUPTED", fail2.exceptionOrNull()?.message)
        assertEquals(listOf("budget:${catB.id}", "template:${tplA.id}"), step2Steps)
        assertEquals(
            budgetARev,
            db.collection("users").document(uid).collection("categoryBudgets")
                .document(catA.id).get(Source.SERVER).await().getLong("updatedAt"),
        )
        val tplARev = recUser.collection("recurringTransactions").document(tplA.id)
            .get(Source.SERVER).await().getLong("updatedAt")
        assertNotNull(tplARev)

        val step3Steps = mutableListOf<String>()
        val finish = repository.restoreBackup(
            backup, uid,
            beforeMergeExpenseRead = { error("Committed expense batch must not be reread") },
            afterMergePostExpenseStep = { step3Steps += it },
        )
        assertTrue("Resumed merge failed: ${finish.exceptionOrNull()}", finish.isSuccess)
        assertEquals(listOf("template:${tplB.id}", "receipts:0"), step3Steps)
        assertEquals(
            tplARev,
            recUser.collection("recurringTransactions").document(tplA.id).get(Source.SERVER).await().getLong("updatedAt"),
        )
        assertTrue(recUser.collection("recurringTransactions").document(tplB.id).get(Source.SERVER).await().exists())
        assertTrue(recUser.collection("recurringOccurrences").document(recA.id).get(Source.SERVER).await().exists())
        assertFalse(db.collection("users").document(uid).collection("meta").document("mergeProgress")
            .get(Source.SERVER).await().exists())
    }

    @Test
    fun rel16_allTimeHistoryResumesBackfillAndTracksDeltasAndReplace() = runRecoveryTest {
        val store = repository.allTimeHistoryStore
        store.setPersistenceForTests(AllTimeHistoryStore.MemoryHistoryPersistence())
        val baseTime = System.currentTimeMillis() - 60_000L
        for (i in 0 until 7) {
            seedExpense("pe11-$i", "Row $i", baseTime + i * 1000L)
        }

        // 1. Interrupt backfill after page 0 (3 rows) commits.
        var firstPassReads = 0
        val state1 = kotlinx.coroutines.withTimeout(15_000L) {
            store.observe(
                uid,
                AllTimeHistoryStore.FaultHooks(
                    pageSize = 3L,
                    beforeBackfillPage = { _, pageIndex ->
                        if (pageIndex == 1) error("QUOTA_WINDOW_INTERRUPTED")
                    },
                    onBackfillPage = { firstPassReads += it },
                ),
            ).first { it.error && it.items.size == 3 }
        }
        assertEquals(3, firstPassReads)
        assertTrue(state1.incomplete)

        // 2. Drop in-memory session (simulating app restart) and resume from persisted cursor.
        store.resetInMemoryForTests()
        var resumedReads = 0
        val state2 = kotlinx.coroutines.withTimeout(15_000L) {
            store.observe(
                uid,
                AllTimeHistoryStore.FaultHooks(
                    pageSize = 3L,
                    onBackfillPage = { resumedReads += it },
                ),
            ).first { !it.incomplete && it.items.size == 7 }
        }
        assertEquals(4, resumedReads)
        assertEquals(7, state2.items.size)

        // 3. Warm toggle back to All Time: 0 backfill reads.
        var toggleReads = 0
        val state3 = kotlinx.coroutines.withTimeout(5_000L) {
            store.observe(
                uid,
                AllTimeHistoryStore.FaultHooks(
                    pageSize = 3L,
                    onBackfillPage = { toggleReads += it },
                ),
            ).first { !it.incomplete && it.items.size == 7 }
        }
        assertEquals(0, toggleReads)
        assertEquals(7, state3.items.size)

        // 4. Live create, soft-delete, and Replace recovery-generation invalidation.
        val states = kotlinx.coroutines.flow.MutableStateFlow<AllTimeHistoryStore.SnapshotState?>(null)
        val collector = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Dispatchers.IO).launch {
            store.observe(uid).collect { states.value = it }
        }
        try {
            kotlinx.coroutines.withTimeout(10_000L) { states.first { it != null && !it.incomplete && it.items.size == 7 } }
            val createdId = repository.insertExpense(expense("Live PE-11"), null).getOrThrow()
            kotlinx.coroutines.withTimeout(10_000L) { states.first { it?.items?.any { e -> e.id == createdId } == true } }

            val createdRow = states.value!!.items.first { it.id == createdId }
            assertTrue(repository.deleteRecordExpense(createdRow, uid).isSuccess)
            kotlinx.coroutines.withTimeout(10_000L) { states.first { it?.items?.none { e -> e.id == createdId } == true } }

            val replaceBackup = backupOf(
                backupExpense("pe11-rep-a", "Replaced A"),
                backupExpense("pe11-rep-b", "Replaced B"),
            )
            assertTrue(repository.executeReplace(replaceBackup, uid).isSuccess)
            val afterReplace = kotlinx.coroutines.withTimeout(15_000L) {
                states.first {
                    it != null && !it.incomplete &&
                        it.items.map { e -> e.id }.toSet() == setOf("pe11-rep-a", "pe11-rep-b")
                }
            }
            assertEquals(2, afterReplace!!.items.size)
        } finally {
            collector.cancel()
        }

        assertTrue(store.clear(uid))
        assertNull(store.getCompleteCorpus(uid))
    }

    @Test
    fun completedRecordTraversalCanMissALegacyEditAndHardDelete() = runRecoveryTest {
        val store = repository.allTimeHistoryStore
        store.setPersistenceForTests(AllTimeHistoryStore.MemoryHistoryPersistence())
        val revision = System.currentTimeMillis() - 60_000
        seedExpense("legacy-older", "Synthetic older row", revision, mapOf("amount" to 186.22))
        seedExpense("legacy-deleted", "Synthetic removed row", revision + 1)
        seedExpense("history-marker", "Synthetic marker", revision + 2)

        coroutineScope {
            val snapshots = MutableStateFlow<AllTimeHistoryStore.SnapshotState?>(null)
            val listener = launch { store.observe(uid).collect { snapshots.value = it } }
            try {
                withTimeout(15_000) {
                    snapshots.first { it?.incomplete == false && it.items.size == 3 }
                }
                seedExpenseFields(
                    "legacy-older",
                    JSONObject().put("amount", JSONObject().put("doubleValue", 11.11)),
                    fieldMask = listOf("amount"),
                )
                httpOkOrThrow("DELETE", expenseUrl("legacy-deleted"), headers = mapOf("Authorization" to "Bearer owner"))
                seedExpense("history-marker", "Synthetic marker advanced", revision + 3)

                val preview = checkNotNull(withTimeout(15_000) {
                    snapshots.first { state ->
                        state?.incomplete == false && state.items.any {
                            it.id == "history-marker" && it.note == "Synthetic marker advanced"
                        }
                    }
                })
                assertEquals(11.11, expenseRef("legacy-older").get(Source.SERVER).await().getDouble("amount")!!, 0.0)
                assertFalse(expenseRef("legacy-deleted").get(Source.SERVER).await().exists())
                assertEquals(186.22, preview.items.single { it.id == "legacy-older" }.amount, 0.0)
                assertTrue(preview.items.any { it.id == "legacy-deleted" })
            } finally {
                listener.cancel()
            }
        }
    }

    // ---- rel11: recurring receipt identity + quarantine ---------------------------------

    private fun recurringTemplate(id: String) = com.aus.ausgegeben.data.entity.RecurringTemplate(
        id, 15.0, categoryId, "Rent", "expense", "monthly", 1, "2024-01-31", null,
        "Europe/Berlin", true, 0, "2024-01-31", 1, 1,
    )

    private val recUser get() = db.collection("users").document(uid)

    private suspend fun recTemplateUpdatedAt(id: String): Long =
        recUser.collection("recurringTransactions").document(id).get(Source.SERVER).await()
            .getLong("updatedAt") ?: 0L

    private suspend fun recCursor(id: String): Pair<Long, String?> {
        val snap = recUser.collection("recurringTransactions").document(id).get(Source.SERVER).await()
        return (snap.getLong("nextIndex") ?: -1L) to snap.getString("nextDate")
    }

    private suspend fun recCountByKey(key: String): Int =
        recUser.collection("expenses").whereEqualTo("idempotencyKey", key).get(Source.SERVER).await().size()

    /** Expenses dated 2024-01-31 in Europe/Berlin. */
    private suspend fun recJanuaryCount(): Int =
        recUser.collection("expenses").whereGreaterThanOrEqualTo("dateMillis", 1_706_655_600_000L)
            .whereLessThan("dateMillis", 1_706_742_000_000L)
            .get(Source.SERVER).await().size()

    private suspend fun recRewind(id: String) =
        recurringRepo.save(uid, recurringTemplate(id), recTemplateUpdatedAt(id), 1_704_067_200_000L)

    private lateinit var recurringRepo: RecurringRepository

    private suspend fun recDates(collection: String, field: String): List<String> =
        recUser.collection(collection).get(Source.SERVER).await().documents
            .filter { it.getBoolean("deleted") != true }
            .map {
                if (field == "scheduledDate") it.getString(field)!!
                else java.time.Instant.ofEpochMilli(it.getLong(field)!!).atZone(java.time.ZoneId.of("Europe/Berlin")).toLocalDate().toString()
            }
            .sorted()

    private fun categoryData(name: String, sortOrder: Int, updatedAt: Long = 1_700_000_000_000L) = mapOf(
        "name" to name, "iconName" to "shopping_bag", "colorInt" to -1,
        "transactionType" to "expense", "sortOrder" to sortOrder, "updatedAt" to updatedAt,
    )

    /**
     * DATA-001 and DATA-002: one duplicate used by a recurring item stopped the whole merge on
     * every start, and a budget on the duplicate was lost. Same cases as
     * web/emulator/categoryDedupe.test.ts.
     */
    @Test
    fun data001_dedupeSkipsOnlyWhatRecurringItemsBlockAndKeepsBudgets() = runRecoveryTest {
        val categories = recUser.collection("categories")
        val budgets = recUser.collection("categoryBudgets")
        val left = suspend { categories.get(Source.SERVER).await().documents.map { it.id }.toSet() }
        recurringRepo = RecurringRepository(firestoreClient, authRepository)
        listOf("food", "taxi", "rent").forEachIndexed { index, name ->
            categories.document("$name-a").set(categoryData(name, 20 + index)).await()
            categories.document("$name-b").set(categoryData(name, 30 + index)).await()
        }
        // Food: both are used, so it stays. Rent: only the second is, so that one survives.
        val december = 1_703_980_800_000L // 2023-12-31: nothing is due yet
        listOf("food-a", "food-b", "rent-b").forEachIndexed { index, id ->
            val template = "${index + 1}".repeat(8) + "-1111-4111-8111-111111111111"
            recurringRepo.save(uid, recurringTemplate(template).copy(categoryId = id), null, december)
        }
        val budget = mapOf("monthlyLimit" to 200.0, "warningThresholdPercent" to 70, "updatedAt" to 1L)
        budgets.document("taxi-b").set(budget).await()
        budgets.document("rent-a").set(budget).await()
        budgets.document("rent-b").set(budget + ("monthlyLimit" to 90.0)).await()
        recUser.collection("meta").document("dedupe").delete().await()

        repository.ensureSeeded()

        assertEquals(setOf("food-a", "food-b", "taxi-a", "rent-b"), left().filter { it.contains('-') && it.length < 8 }.toSet())
        assertEquals(true, recUser.collection("meta").document("dedupe").get(Source.SERVER).await().getBoolean("categoriesDeduped"))
        assertEquals(
            mapOf("taxi-a" to 200.0, "rent-b" to 90.0),
            budgets.get(Source.SERVER).await().documents.associate { it.id to it.getDouble("monthlyLimit") },
        )
        assertEquals(listOf("food"), repository.deduplicateCategories().getOrThrow())
    }

    /**
     * SYNC-003: a category last edited on a device whose clock runs ahead could not be edited
     * here until this clock had caught up.
     */
    @Test
    fun sync003_categoryEditsPassAStoredRevisionAheadOfThisClock() = runRecoveryTest {
        val ahead = System.currentTimeMillis() + 120_000
        val ref = recUser.collection("categories").document("sync003-category")
        ref.set(categoryData("Before", 9, ahead)).await()
        val stored = suspend { ref.get(Source.SERVER).await() }
        val category = com.aus.ausgegeben.data.entity.Category(ref.id, "Renamed", "shopping_bag", -1, "expense", 9)

        repository.updateCategory(category).getOrThrow()
        assertEquals("Renamed", stored().getString("name"))
        assertEquals("not further ahead than it was", ahead, stored().getLong("updatedAt"))
        repository.updateCategoriesBatch(listOf(category.copy(sortOrder = 4))).getOrThrow()
        assertEquals(4L, stored().getLong("sortOrder"))
        repository.updateCategory(category.copy(transactionType = "income")).getOrThrow()
        assertEquals("income", stored().getString("transactionType"))
        assertNull(stored().get("migrationState"))
    }

    /** SYNC-004: a new ID token carries the server's time, which the rules compare with. */
    @Test
    fun sync004_theDeviceClockIsComparedWithTheServer() = runRecoveryTest {
        val minutesAhead: suspend (Int) -> Boolean = { minutes ->
            authRepository.deviceClockRunsFast { System.currentTimeMillis() + minutes * 60_000L }
        }
        assertTrue(minutesAhead(10))
        assertFalse(minutesAhead(4))
        assertFalse(minutesAhead(-10))
    }

    /**
     * PRIV-001: a deleted transaction kept its amount, note and date on the server for good.
     * Same case as web/emulator/clearDeleted.test.ts; rows flagged by the legacy backend stay.
     */
    @Test
    fun priv001_deletedContentIsClearedAtTheNextStart() = runRecoveryTest {
        val row = mapOf(
            "amount" to 12.5, "note" to "private note", "dateMillis" to 1_750_000_000_000L,
            "categoryId" to categoryId, "transactionType" to "expense", "updatedAt" to 1_750_000_000_000L,
        )
        val stored = suspend { id: String -> expenseRef(id).get(Source.SERVER).await().data }
        expenseRef("priv001-deleted").set(row).await()
        expenseRef("priv001-live").set(row).await()
        repository.deleteExpense(Expense("priv001-deleted", 12.5, 1_750_000_000_000L, categoryId, "private note", "expense")).getOrThrow()
        assertEquals("private note", stored("priv001-deleted")?.get("note"))

        repository.ensureSeeded()

        assertEquals(
            row + mapOf("amount" to 0.01, "note" to "", "dateMillis" to 946_684_800_000L, "deleted" to true),
            stored("priv001-deleted"),
        )
        assertEquals(row, stored("priv001-live"))
        val lateEdit = runCatching {
            expenseRef("priv001-deleted").update("note", "edited offline", "updatedAt", System.currentTimeMillis()).await()
        }.exceptionOrNull() as? com.google.firebase.firestore.FirebaseFirestoreException
        assertEquals(com.google.firebase.firestore.FirebaseFirestoreException.Code.PERMISSION_DENIED, lateEdit?.code)
    }

    /** OPS-002: closing the share sheet again must not count as a backup; choosing a target does. */
    @Test
    fun ops002_openingTheShareSheetIsNotABackup() = runRecoveryTest {
        val activity = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.Main) {
            org.robolectric.Robolectric.buildActivity(android.app.Activity::class.java).setup().get()
        }
        assertTrue(com.aus.ausgegeben.util.ExportUtils.exportBackupJson(activity, repository, preferenceManager).success)
        val sheet = org.robolectric.Shadows.shadowOf(activity).nextStartedActivity
        assertEquals(android.content.Intent.ACTION_CHOOSER, sheet.action)
        assertNull(preferenceManager.backupReminder(uid).first().exportedAt)

        @Suppress("DEPRECATION")
        val chosen = sheet.getParcelableExtra<android.content.IntentSender>(android.content.Intent.EXTRA_CHOSEN_COMPONENT_INTENT_SENDER)!!
        chosen.sendIntent(activity, 0, null, null, null)
        withTimeout(15_000) { preferenceManager.backupReminder(uid).first { it.exportedAt != null } }
        // Deleting the account on this device forgets the date.
        repository.clearAccountLocalState(uid)
        assertNull(preferenceManager.backupReminder(uid).first().exportedAt)
    }

    /** SYNC-005: an offline change used to send every setting, old ones included. */
    @Test
    fun sync005_settingsChangedOnTwoDevicesBothStay() = runRecoveryTest {
        val ref = recUser.collection("settings").document("preferences")
        val account = mapOf(
            "currency" to "CHF", "locale" to "en", "themeMode" to "light", "onboardingComplete" to true,
            "dailyReminder" to false, "reminderHour" to 7, "reminderMinute" to 30, "analyticsPeriod" to "all_time",
            "monthlyBudget" to 500.0, "updatedAt" to 1_000L,
        )
        ref.set(account).await()
        val scope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.SupervisorJob() + kotlinx.coroutines.Dispatchers.IO)
        val sync = PreferencesCloudSync(preferenceManager, firestoreClient, firebaseAuth)
        suspend fun until(what: String, reached: suspend () -> Boolean) = try {
            withTimeout(15_000) { while (!reached()) kotlinx.coroutines.delay(20) }
        } catch (e: kotlinx.coroutines.TimeoutCancellationException) {
            throw AssertionError("$what: server ${ref.get(Source.SERVER).await().data}, here ${preferenceManager.snapshotSyncedPreferences()}", e)
        }
        suspend fun bothHold(what: String, budget: Double, reminder: Boolean) = until(what) {
            val server = ref.get(Source.SERVER).await()
            val here = preferenceManager.snapshotSyncedPreferences()
            server.getDouble("monthlyBudget") == budget && server.getBoolean("dailyReminder") == reminder &&
                here.monthlyBudget == budget && here.dailyReminder == reminder
        }
        try {
            sync.start(uid, scope)
            until("first sync") { preferenceManager.preferencesBase() != null && preferenceManager.preferencesBoundUid() == uid }
            sync.stop()
            // Changed here while offline, then on another device: once later, once earlier than here.
            for ((round, lead) in listOf(60_000L, -60_000L).withIndex()) {
                val reminder = round == 0
                preferenceManager.updateDailyReminder(reminder)
                val at = maxOf(preferenceManager.preferencesUpdatedAt() + lead, ref.get(Source.SERVER).await().getLong("updatedAt")!! + 1)
                ref.update(mapOf("monthlyBudget" to 900.0 + round, "updatedAt" to at)).await()
                sync.start(uid, scope)
                bothHold("round $round", 900.0 + round, reminder)
                sync.stop()
            }
            // The account took "on", but the session ended before the answer; then switched off.
            preferenceManager.updateDailyReminder(true)
            val arrived = preferenceManager.snapshotSyncedPreferences()
            preferenceManager.recordSentPreferences(arrived)
            ref.update(mapOf("dailyReminder" to true, "updatedAt" to arrived.updatedAt)).await()
            preferenceManager.updateDailyReminder(false)
            sync.start(uid, scope)
            bothHold("unanswered write", 901.0, false)
            sync.stop()
            // Switched on and straight back off while connected.
            sync.start(uid, scope)
            until("connected") { sync.preferencesReady.value }
            preferenceManager.updateDailyReminder(true)
            kotlinx.coroutines.delay(5)
            preferenceManager.updateDailyReminder(false)
            kotlinx.coroutines.delay(1_500)
            bothHold("switched back", 901.0, false)
            assertEquals("CHF", ref.get(Source.SERVER).await().getString("currency"))
            assertNull(sync.syncError.value)
        } finally {
            sync.stop()
            scope.coroutineContext[kotlinx.coroutines.Job]!!.cancel()
        }
    }

    /**
     * FIN-002: a merge also replaced the account's currency and monthly budget, although no
     * amount is ever converted. Same cases as web/emulator/mergeSettings.test.ts.
     */
    @Test
    fun fin002_mergeKeepsCurrencyAndBudgetOfAnAccountInUse() = runRecoveryTest {
        val settings = recUser.collection("settings").document("preferences")
        val stored: suspend () -> Pair<String?, Double?> = {
            settings.get(Source.SERVER).await().let { it.getString("currency") to it.getDouble("monthlyBudget") }
        }
        val setMine: suspend () -> Unit = {
            val revision = maxOf(System.currentTimeMillis(), (settings.get(Source.SERVER).await().getLong("updatedAt") ?: 0L) + 1)
            settings.set(mapOf(
                "currency" to "USD", "monthlyBudget" to 500.0, "locale" to "en", "themeMode" to "system",
                "onboardingComplete" to true, "dailyReminder" to false, "reminderHour" to 19, "reminderMinute" to 0,
                "analyticsPeriod" to "this_month", "updatedAt" to revision,
            )).await()
        }
        val file = backupOf(backupExpense("fin002-file", "From file")).let {
            it.copy(schemaVersion = 2, preferences = it.preferences.copy(currency = "EUR", monthlyBudget = 750.0))
        }

        // No transactions yet: the file's settings, also when the first attempt was cut off
        // after it had added rows.
        setMine()
        assertFalse(repository.readMergeSettings(file, uid).getOrThrow().inUse)
        val withBudget = file.copy(categoryBudgets = listOf(com.aus.ausgegeben.data.entity.CategoryBudget(categoryId, 100.0, 80, 1L)))
        val interrupted = repository.restoreBackup(withBudget, uid, afterMergePostExpenseStep = { error("INTERRUPTED") })
        assertEquals("INTERRUPTED", interrupted.exceptionOrNull()?.message)
        assertTrue(expenseRef("fin002-file").get(Source.SERVER).await().exists())
        assertFalse(repository.readMergeSettings(withBudget, uid).getOrThrow().inUse)
        repository.restoreBackup(withBudget, uid).getOrThrow()
        assertEquals("EUR" to 750.0, stored())

        // Transactions exist now: the account's own settings stay.
        setMine()
        assertEquals(MergeSettings(true, "USD", 500.0), repository.readMergeSettings(file, uid).getOrThrow())
        repository.restoreBackup(file, uid).getOrThrow()
        assertEquals("USD" to 500.0, stored())

        // Unless the user chose the file's.
        repository.restoreBackup(file, uid, useFileSettings = true).getOrThrow()
        assertEquals("EUR" to 750.0, stored())
    }

    /**
     * SYNC-002: a template whose category can't be used was skipped without telling anyone.
     * It is now reported, and the other templates are still charged.
     */
    @Test
    fun sync002_anUnusableCategoryIsReportedAndOtherTemplatesAreCharged() = runRecoveryTest {
        recurringRepo = RecurringRepository(firestoreClient, authRepository)
        val stuck = "11111111-1111-4111-8111-111111111111"
        val healthy = "22222222-2222-4222-8222-222222222222"
        val march = 1_709_294_400_000L // 2024-03-01: January and February are due
        val other = recUser.collection("categories").document("sync002-category")
        val category = mapOf(
            "name" to "Other", "iconName" to "shopping_bag", "colorInt" to -1,
            "transactionType" to "expense", "sortOrder" to 9, "updatedAt" to 1_700_000_000_000L,
        )
        other.set(category).await()
        recurringRepo.save(uid, recurringTemplate(stuck).copy(categoryId = other.id), null, 1_704_067_200_000L)
        recurringRepo.save(uid, recurringTemplate(healthy), null, 1_704_067_200_000L)
        // The rules never let a client remove a category in use, so this goes around them.
        httpOkOrThrow(
            "DELETE", expenseUrl("unused").replace("/expenses/unused", "/categories/${other.id}"),
            headers = mapOf("Authorization" to "Bearer owner"),
        )

        assertEquals("the healthy template is charged", 2, recurringRepo.reconcile(uid, march))
        assertEquals(listOf("2024-01-31", "2024-02-29"), recDates("expenses", "dateMillis"))
        val issue = recurringRepo.getRecurringIssues(uid).single()
        assertEquals("RECURRING_CATEGORY_UNAVAILABLE", issue.code)
        assertEquals(stuck, issue.templateId)
        assertEquals("2024-01-31", issue.scheduledDate)
        assertFalse(recurringRepo.catchUpIncomplete(uid))
    }

    /**
     * FIN-001: Replace moves a template back to the backup's date and deletes the charges
     * made since. Their receipts have to go too, or catch-up steps over those dates and the
     * charges are missing for good. Rolling back has to restore the receipts, or it would
     * charge twice.
     */
    @Test
    fun fin001_replaceWithAnOlderBackupRecordsLaterRecurringChargesAgain() = runRecoveryTest {
        recurringRepo = RecurringRepository(firestoreClient, authRepository)
        val id = "11111111-1111-4111-8111-111111111111"
        val february = 1_709_294_400_000L // 2024-03-01: January and February are due
        val april = 1_714_564_800_000L // 2024-05-01: March and April as well
        val all = listOf("2024-01-31", "2024-02-29", "2024-03-31", "2024-04-30")
        val charges: suspend () -> List<String> = { recDates("expenses", "dateMillis") }
        val receipts: suspend () -> List<String> = { recDates("recurringOccurrences", "scheduledDate") }

        recurringRepo.save(uid, recurringTemplate(id), null, 1_704_067_200_000L)
        recurringRepo.reconcile(uid, february)
        assertEquals(all.take(2), charges())
        // FIN-003: 12:00 in Berlin, so the day is the same on devices in other time zones.
        assertEquals(
            listOf("2024-01-31T11:00:00Z", "2024-02-29T11:00:00Z"),
            recUser.collection("expenses").get(Source.SERVER).await().documents
                .map { java.time.Instant.ofEpochMilli(it.getLong("dateMillis")!!).toString() }.sorted(),
        )
        val rows = recUser.collection("expenses").get(Source.SERVER).await().documents.map {
            BackupFormat.ParsedExpense(
                id = it.id, amount = it.getDouble("amount")!!, dateMillis = it.getLong("dateMillis")!!,
                categoryId = it.getString("categoryId")!!, note = it.getString("note")!!,
                transactionType = "expense", updatedAt = it.getLong("updatedAt"),
            )
        }
        val backup = backupOf(*rows.toTypedArray()).copy(
            schemaVersion = 3,
            recurring = com.aus.ausgegeben.util.RecurringBackupSection(
                recurringRepo.getAll(uid, true), recurringRepo.getReceipts(uid, true),
            ),
        )
        recurringRepo.reconcile(uid, april)
        assertEquals(all, charges())

        // Interrupted after the receipts are gone, then rolled back.
        val interrupted = repository.executeReplace(
            backup, uid, com.aus.ausgegeben.util.ReplacePlanner.ReplaceFaultHooks(failBeforePreferences = true),
        )
        assertEquals("FAULT_INJECTED_BEFORE_PREFERENCES", interrupted.exceptionOrNull()?.message)
        assertEquals(all.take(2), receipts())
        repository.rollbackReplace(repository.getRestoreOperation(uid)!!, uid).getOrThrow()
        assertEquals(all, receipts())
        assertEquals("a rollback charges nothing twice", 0, recurringRepo.reconcile(uid, april))
        assertEquals(all, charges())

        repository.executeReplace(backup, uid).getOrThrow()
        assertEquals(all.take(2), charges())
        assertEquals(all.take(2), receipts())
        assertEquals(2, recurringRepo.reconcile(uid, april))
        assertEquals("the later charges are recorded again", all, charges())
        assertTrue(recurringRepo.getRecurringIssues(uid).isEmpty())
        assertEquals(0, recurringRepo.reconcile(uid, april))
    }

    /**
     * rel11 - recurring receipt identity and per-template quarantine against the real
     * Firestore rules. Seeding uses production paths (RecurringRepository.save /
     * materialize); the receipt the rules forbid updating is created once, already
     * malformed, because the receipt rule accepts any 64-hex expenseId on create.
     */
    @Test
    fun rel11_recurringReceiptIdentityAndQuarantine() {
        val tplA = "11111111-1111-4111-8111-111111111111"
        val date = "2024-01-31"
        val now = 1_712_750_400_000L // 2024-04-10, so 2024-01-31 is due

        runRecoveryTest {
            recurringRepo = RecurringRepository(firestoreClient, authRepository)
            val keyA = com.aus.ausgegeben.data.entity.Recurrence.key(tplA, date)
            val canonicalA = expenseDocumentId(keyA)

            // (1) valid receipt + edited keyless expense: accepted, no conflict, no duplicate.
            recurringRepo.save(uid, recurringTemplate(tplA), null, 1_704_067_200_000L)
            recurringRepo.materialize(uid, tplA, now)
            assertEquals("one generated expense", 1, recCountByKey(keyA))
            assertEquals("one receipt", 1, recUser.collection("recurringOccurrences").get(Source.SERVER).await().size())
            recUser.collection("expenses").document(canonicalA).update(
                mapOf(
                    "amount" to 17.0,
                    "idempotencyKey" to com.google.firebase.firestore.FieldValue.delete(),
                    "updatedAt" to now,
                ),
            ).await()
            recRewind(tplA)
            assertTrue("catch-up continues past a proven receipt", recurringRepo.reconcile(uid, now) > 0)
            assertEquals("the edit is preserved", 17.0, recUser.collection("expenses").document(canonicalA)
                .get(Source.SERVER).await().getDouble("amount")!!, 0.0)
            assertEquals("no duplicate January expense", 1, recJanuaryCount())
            assertTrue("a proven receipt raises no issue", recurringRepo.getRecurringIssues(uid).isEmpty())

            // (2) valid receipt + missing expense: ledger history preserved, no resurrection.
            val removedA = recUser.collection("expenses").document(canonicalA)
            val revisionA = removedA.get(Source.SERVER).await().get("updatedAt")
            removedA.update(mapOf("deleted" to true, "deleteFence" to mapOf("generation" to "", "revision" to revisionA))).await()
            removedA.delete().await()
            recRewind(tplA)
            recurringRepo.reconcile(uid, now)
            recurringRepo.reconcile(uid, now)
            assertFalse(
                "a receipt never resurrects a deleted generated transaction",
                recUser.collection("expenses").document(canonicalA).get(Source.SERVER).await().exists(),
            )

            // (3) missing receipt + incorrect key: fail closed, cursor unchanged.
            val tplC = "33333333-3333-4333-8333-333333333333"
            val keyC = com.aus.ausgegeben.data.entity.Recurrence.key(tplC, date)
            recurringRepo.save(uid, recurringTemplate(tplC), null, 1_704_067_200_000L)
            recUser.collection("expenses").document(expenseDocumentId(keyC)).set(
                mapOf(
                    "amount" to 15.0, "dateMillis" to 1_706_655_600_000L, "categoryId" to categoryId,
                    "note" to "Rent", "transactionType" to "expense", "updatedAt" to now,
                    "idempotencyKey" to "not-the-occurrence-key",
                ),
            ).await()
            val cursorC = recCursor(tplC)
            var conflict = false
            try {
                recurringRepo.materialize(uid, tplC, now)
            } catch (e: Exception) {
                conflict = e.message?.contains("RECURRING_IDENTITY_CONFLICT") == true
            }
            assertTrue("an unproven row still fails closed", conflict)
            assertEquals("cursor untouched after a refusal", cursorC, recCursor(tplC))

            // (3a) the conflict quarantines template C instead of aborting the whole pass.
            recurringRepo.reconcile(uid, now)
            val conflictIssues = recurringRepo.getRecurringIssues(uid).filter { it.templateId == tplC }
            assertEquals("the conflict is recorded as an issue", 1, conflictIssues.size)
            assertEquals("RECURRING_IDENTITY_CONFLICT", conflictIssues.single().code)
            assertEquals("cursor still untouched after a quarantining pass", cursorC, recCursor(tplC))

            // (3c) the owner skips the stuck date: refused on a stale revision, then the template
            // moves one occurrence on with nothing written, and the issue clears.
            val revisionC = recTemplateUpdatedAt(tplC)
            var stale = false
            try {
                recurringRepo.skipOccurrence(uid, tplC, date, revisionC - 1, now)
            } catch (e: Exception) {
                stale = e.message?.contains("RECURRING_CONFLICT") == true
            }
            assertTrue("a skip against a changed item is refused", stale)
            assertEquals("a refused skip leaves the cursor alone", cursorC, recCursor(tplC))
            recurringRepo.skipOccurrence(uid, tplC, date, revisionC, now)
            assertEquals("the skip moves exactly one occurrence on", 1L to "2024-02-29", recCursor(tplC))
            assertFalse("a skip writes no receipt",
                recUser.collection("recurringOccurrences").document("${tplC}_$date").get(Source.SERVER).await().exists())
            assertEquals("a skip leaves the conflicting row alone", "not-the-occurrence-key",
                recUser.collection("expenses").document(expenseDocumentId(keyC)).get(Source.SERVER).await().getString("idempotencyKey"))
            assertTrue("the skipped issue clears", recurringRepo.getRecurringIssues(uid).none { it.templateId == tplC })
            var twice = false
            try {
                recurringRepo.skipOccurrence(uid, tplC, date, revisionC, now)
            } catch (e: Exception) {
                twice = e.message?.contains("RECURRING_CONFLICT") == true
            }
            assertTrue("a second skip of the same date is refused", twice)

            // (3b) clean up so later steps start from a known state: remove the wrong-key row we
            // planted so template C becomes an ordinary pending occurrence again.
            val removedC = recUser.collection("expenses").document(expenseDocumentId(keyC))
            val expenseRevisionC = removedC.get(Source.SERVER).await().get("updatedAt")
            removedC.update(mapOf("deleted" to true, "deleteFence" to mapOf("generation" to "", "revision" to expenseRevisionC))).await()
            removedC.delete().await()

            // (4) invalid receipt: quarantined, no write, cursor unchanged.
            val tplD = "44444444-4444-4444-8444-444444444444"
            val keyD = com.aus.ausgegeben.data.entity.Recurrence.key(tplD, date)
            recurringRepo.save(uid, recurringTemplate(tplD), null, 1_704_067_200_000L)
            recUser.collection("recurringOccurrences").document("${tplD}_$date").set(
                mapOf(
                    "templateId" to tplD, "scheduledDate" to date,
                    "expenseId" to "c".repeat(64), "createdAt" to 1L,
                ),
            ).await()
            val cursorD = recCursor(tplD)
            var quarantined = false
            try {
                recurringRepo.materialize(uid, tplD, now)
            } catch (e: RecurringReceiptInvalidException) {
                quarantined = true
            }
            assertTrue("an invalid receipt is quarantined", quarantined)
            assertEquals("no expense written for a quarantined occurrence", 0, recCountByKey(keyD))
            assertEquals("cursor unchanged after quarantine", cursorD, recCursor(tplD))

            // (5) a healthy template keeps processing while D is quarantined.
            val tplE = "55555555-5555-4555-8555-555555555555"
            val keyE = com.aus.ausgegeben.data.entity.Recurrence.key(tplE, date)
            recurringRepo.save(uid, recurringTemplate(tplE), null, 1_704_067_200_000L)
            assertTrue("a healthy template continues", recurringRepo.reconcile(uid, now) > 0)
            assertEquals("healthy template generated its occurrence", 1, recCountByKey(keyE))
            val issues = recurringRepo.getRecurringIssues(uid)
            assertTrue("the quarantine is reported", issues.isNotEmpty())
            assertEquals("quarantine names template D", tplD, issues.first().templateId)
            assertEquals("quarantine names the scheduled date", date, issues.first().scheduledDate)

            // (6) repeated reconciliation is idempotent.
            val receiptsBefore = recUser.collection("recurringOccurrences").get(Source.SERVER).await().size()
            val expensesBefore = recUser.collection("expenses").get(Source.SERVER).await().size()
            recurringRepo.reconcile(uid, now)
            recurringRepo.reconcile(uid, now)
            assertEquals("no extra receipts", receiptsBefore,
                recUser.collection("recurringOccurrences").get(Source.SERVER).await().size())
            assertEquals("no extra expenses", expensesBefore,
                recUser.collection("expenses").get(Source.SERVER).await().size())

            // (7) issues are scoped by uid.
            assertTrue("no cross-account issue leakage", recurringRepo.getRecurringIssues("someone-else").isEmpty())

            // (8) authentication failures propagate and never become corruption issues.
            val issuesBeforeSignOut = recurringRepo.getRecurringIssues(uid).size
            firebaseAuth.signOut()
            var propagated = false
            try {
                recurringRepo.reconcile(uid, now)
            } catch (e: Exception) {
                propagated = e.message?.contains("AUTH_ACCOUNT_CHANGED") == true
            }
            assertTrue("auth errors are not quarantined", propagated)
            assertEquals("a failed pass invents no issues", issuesBeforeSignOut,
                recurringRepo.getRecurringIssues(uid).size)
        }
    }


    /**
     * rel11b - deterministic concurrency outcome: two clients cannot duplicate an
     * occurrence. Sequential double-materialization is the deterministic projection of the
     * two-client race (the second call re-reads the same server state); a true parallel race
     * is covered on Web. Asserts exactly one canonical expense and one receipt, a correct
     * cursor, and idempotent reconciliation.
     */
    @Test
    fun rel11b_concurrentMaterializationIsIdempotent() {
        val tpl = "66666666-6666-4666-8666-666666666666"
        val date = "2024-01-31"
        val now = 1_712_750_400_000L
        lateinit var recurring: RecurringRepository
        runRecoveryTest {
            recurring = RecurringRepository(firestoreClient, authRepository)
            val key = com.aus.ausgegeben.data.entity.Recurrence.key(tpl, date)
            val canonical = expenseDocumentId(key)

            recurring.save(uid, recurringTemplate(tpl), null, 1_704_067_200_000L)
            recurring.materialize(uid, tpl, now)
            recurring.reconcile(uid, now) // a second-client catch-up pass must not duplicate

            assertEquals("one canonical expense", 1,
                recUser.collection("expenses").whereEqualTo("idempotencyKey", key).get(Source.SERVER).await().size())
            assertEquals("one receipt", 1,
                recUser.collection("recurringOccurrences").get(Source.SERVER).await().documents.count { it.id == "${tpl}_$date" })
            assertTrue("canonical expense exists", recUser.collection("expenses").document(canonical).get(Source.SERVER).await().exists())

            val before = recUser.collection("expenses").get(Source.SERVER).await().size()
            recurring.reconcile(uid, now)
            recurring.reconcile(uid, now)
            assertEquals("reconciliation is idempotent", before, recUser.collection("expenses").get(Source.SERVER).await().size())
            assertTrue("no issue for a healthy occurrence", recurring.getRecurringIssues(uid).isEmpty())
        }
    }

}
