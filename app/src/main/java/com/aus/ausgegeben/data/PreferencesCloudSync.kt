package com.aus.ausgegeben.data

import android.util.Log
import androidx.appcompat.app.AppCompatDelegate
import androidx.core.os.LocaleListCompat
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.firestore.ListenerRegistration
import com.google.firebase.firestore.MetadataChanges
import com.google.firebase.firestore.SetOptions
import com.aus.ausgegeben.util.CurrencyUtils
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withContext
import javax.inject.Inject
import javax.inject.Singleton

/**
 * Field-by-field sync for settings prefs (see [mergePreferences]) — same doc as web:
 * `users/{uid}/settings/preferences`
 */
@Singleton
class PreferencesCloudSync @Inject constructor(
    private val preferenceManager: PreferenceManager,
    private val firestoreClient: FirestoreClient,
    private val firebaseAuth: FirebaseAuth,
) {
    private val firestore get() = firestoreClient.get()
    private var registration: ListenerRegistration? = null
    private var pushJob: Job? = null
    private var activeUid: String? = null
    private var activeScope: CoroutineScope? = null
    /**
     * One write or snapshot at a time: a change made during a write is measured against its
     * outcome. Otherwise switching a setting and straight back would look like no change.
     * One per session, so a write stuck in the previous account cannot hold up the next.
     */
    private var lock = Mutex()
    @Volatile private var lastWrittenAt = 0L
    @Volatile private var authoritativeRead = false
    /**
     * Bumped by every [stop]. Snapshot handling and transactions run in coroutines that
     * outlive the listener which started them, so each one checks the generation it began
     * in before touching shared state. After an account switch, [PreferenceManager] holds
     * the next account's values: applying the previous account's winner there (budget,
     * currency) or marking it ready would show one account's preferences to another, and
     * last-write-wins could later push them onto the other account's document. Same guard
     * as web preferencesSync.ts `sessionGeneration`.
     */
    @Volatile private var generation = 0L

    private val _syncError = MutableStateFlow<String?>(null)
    /** Non-null when the last push/pull to `users/{uid}/settings/preferences` failed. */
    val syncError: StateFlow<String?> = _syncError.asStateFlow()

    private val _syncing = MutableStateFlow(false)
    /** True while a preferences write transaction is in flight. */
    val syncing: StateFlow<Boolean> = _syncing.asStateFlow()

    private val _preferencesReady = MutableStateFlow(false)
    /**
     * True after the first preferences snapshot for the active uid has been applied
     * (or failed safely). Used to defer locale-sensitive work like category seeding.
     */
    val preferencesReady: StateFlow<Boolean> = _preferencesReady.asStateFlow()

    /**
     * STOR-2: a sealed preference that exists locally but cannot be decrypted must
     * never be pushed to the cloud as its default — that would overwrite the user's
     * real synced values. [PreferenceManager.snapshotSyncedPreferences] throws
     * [PrefsCrypto.SealedValueUnreadableException] for that case; refuse the push and
     * surface a sync error instead of letting the exception kill the collecting
     * coroutine.
     */
    private suspend fun snapshotForPush(): SyncedPreferences? = try {
        preferenceManager.snapshotSyncedPreferences()
    } catch (e: PrefsCrypto.SealedValueUnreadableException) {
        Log.w(TAG, "local preferences unreadable; refusing to push defaults", e)
        _syncError.value = SYNC_ERROR_GENERIC
        null
    }

    fun start(uid: String, scope: CoroutineScope) {
        if (activeUid == uid && registration != null) return
        stop()
        activeUid = uid
        activeScope = scope
        val sessionLock = Mutex()
        lock = sessionLock
        _preferencesReady.value = false
        val session = generation
        fun current() = session == generation && activeUid == uid
        val ref = firestore
            .collection("users")
            .document(uid)
            .collection(FirestorePaths.SETTINGS_COLLECTION)
            .document(FirestorePaths.PREFERENCES_DOC)

        registration = ref.addSnapshotListener(MetadataChanges.INCLUDE) { snap, error ->
            if (!current()) return@addSnapshotListener
            if (error != null) {
                Log.w(TAG, "preferences listener error", error)
                _syncError.value = mapSyncFailure(error)
                _preferencesReady.value = true
                return@addSnapshotListener
            }
            scope.launch(Dispatchers.IO) {
                var readyAfterSnapshot = true
                sessionLock.lock()
                try {
                    if (!current()) return@launch
                    val localAt = preferenceManager.preferencesUpdatedAt()
                    if (snap == null) return@launch
                    if (!snap.exists()) {
                        // A cache-only "not found" is not the server's answer (an empty
                        // cache on a slow connection reports it). Creating the document
                        // from local values here stamped them "now", and the next server
                        // snapshot then lost last-write-wins to those defaults, overwriting
                        // the real cloud preferences. Web has the same rule (await_server).
                        if (shouldCreateFromLocal(exists = false, fromCache = snap.metadata.isFromCache)) {
                            authoritativeRead = true
                            // No cloud document: this device's values become the account's.
                            preferenceManager.bindPreferencesTo(uid)
                            push(uid, session)
                        } else {
                            readyAfterSnapshot = false
                        }
                        return@launch
                    }
                    if (!snap.metadata.isFromCache) {
                        authoritativeRead = true
                    }
                    val remote = parseRemote(snap.data) ?: return@launch
                    authoritativeRead = true
                    // A server answer is needed before local values may become bound:
                    // a stale cached copy of the document must not settle the first sync.
                    val bound = preferenceManager.preferencesBoundUid() == uid
                    if (!bound && snap.metadata.isFromCache) {
                        readyAfterSnapshot = false
                        return@launch
                    }
                    if (bound && preferenceManager.preferencesBase() != null) {
                        if (adoptRemote(remote) && current()) push(uid, session)
                        return@launch
                    }
                    when (prefsSyncAction(remote.updatedAt, localAt, bound)) {
                        PrefsLwwAction.APPLY_REMOTE, PrefsLwwAction.HOLD -> applyRemote(
                            if (bound) {
                                remote
                            } else {
                                // Onboarding just finished on this device stays finished.
                                remote.copy(
                                    onboardingComplete = remote.onboardingComplete ||
                                        preferenceManager.onboardingCompleteFlow.first(),
                                )
                            },
                            base = remote,
                        )
                        PrefsLwwAction.PUSH_LOCAL -> push(uid, session)
                    }
                    if (!bound && current()) preferenceManager.bindPreferencesTo(uid)
                } finally {
                    sessionLock.unlock()
                    if (readyAfterSnapshot && current()) _preferencesReady.value = true
                }
            }
        }

        pushJob = scope.launch(Dispatchers.IO) {
            preferenceManager.preferencesUpdatedAtFlow.conflate().collect { at ->
                if (activeUid != uid || !authoritativeRead) return@collect
                // Values taken over from the account carry its revision and need no write.
                sessionLock.withLock { if (at > lastWrittenAt) push(uid, session) }
            }
        }
    }

    fun stop() {
        generation++
        registration?.remove()
        registration = null
        pushJob?.cancel()
        pushJob = null
        activeUid = null
        activeScope = null
        lastWrittenAt = 0L
        authoritativeRead = false
        _syncError.value = null
        _syncing.value = false
        _preferencesReady.value = false
    }

    fun retry() {
        val uid = activeUid ?: return
        val scope = activeScope ?: return
        val session = generation
        val sessionLock = lock
        scope.launch(Dispatchers.IO) {
            sessionLock.withLock {
                lastWrittenAt = 0L
                push(uid, session)
            }
        }
    }

    private fun mapSyncFailure(error: Exception): String {
        return when {
            error is com.google.firebase.firestore.FirebaseFirestoreException &&
                error.code == com.google.firebase.firestore.FirebaseFirestoreException.Code.PERMISSION_DENIED ->
                SYNC_ERROR_PERMISSION
            error is com.google.firebase.firestore.FirebaseFirestoreException &&
                (error.code == com.google.firebase.firestore.FirebaseFirestoreException.Code.UNAVAILABLE ||
                    error.code == com.google.firebase.firestore.FirebaseFirestoreException.Code.DEADLINE_EXCEEDED) ->
                SYNC_ERROR_NETWORK
            else -> SYNC_ERROR_GENERIC
        }
    }

    private suspend fun applyRemote(remote: SyncedPreferences, base: SyncedPreferences) {
        lastWrittenAt = remote.updatedAt
        preferenceManager.applySyncedPreferences(remote, base)
        preferenceManager.setLastCloudSyncAt(System.currentTimeMillis())
        _syncError.value = null
        applyLocale(remote.locale)
    }

    /** See [PreferenceManager.adoptSyncedPreferences]. */
    private suspend fun adoptRemote(remote: SyncedPreferences, written: SyncedPreferences? = null): Boolean {
        val language = preferenceManager.languageFlow.first()
        val previousWrite = lastWrittenAt
        lastWrittenAt = maxOf(previousWrite, remote.updatedAt)
        val unsent = try {
            preferenceManager.adoptSyncedPreferences(remote, written)
        } catch (e: PrefsCrypto.SealedValueUnreadableException) {
            Log.w(TAG, "local preferences unreadable; keeping them", e)
            lastWrittenAt = previousWrite
            _syncError.value = SYNC_ERROR_GENERIC
            return false
        }
        preferenceManager.setLastCloudSyncAt(System.currentTimeMillis())
        _syncError.value = null
        preferenceManager.languageFlow.first().let { if (it != language) applyLocale(it) }
        return unsent
    }

    private suspend fun applyLocale(tag: String) = withContext(Dispatchers.Main) {
        AppCompatDelegate.setApplicationLocales(LocaleListCompat.forLanguageTags(tag))
    }

    /** Write this device's settings to the account. Only called while holding [lock]. */
    private suspend fun push(uid: String, session: Long) {
        fun current() = session == generation && activeUid == uid
        if (!current()) return
        // Rules require email_verified — keep local-only until the user confirms.
        if (firebaseAuth.currentUser?.isEmailVerified != true) return
        var payload = snapshotForPush() ?: return
        if (payload.updatedAt <= 0L) {
            val stamped = preferenceManager.ensurePreferencesTimestamp()
            payload = snapshotForPush()?.copy(updatedAt = stamped) ?: return
        }
        if (payload.updatedAt == lastWrittenAt) return
        val base = if (preferenceManager.preferencesBoundUid() == uid) preferenceManager.preferencesBase() else null
        val sent = preferenceManager.sentPreferences()
        _syncing.value = true
        try {
            val ref = firestore
                .collection("users")
                .document(uid)
                .collection(FirestorePaths.SETTINGS_COLLECTION)
                .document(FirestorePaths.PREFERENCES_DOC)
            val winner = firestore.runTransaction { transaction ->
                val rawDoc = transaction.get(ref).data
                val remote = parseRemote(rawDoc)
                val rawUpdatedAt = (rawDoc?.get("updatedAt") as? Number)?.toLong() ?: 0L
                // Firestore retries this callback when another device commits first, so the
                // merge always starts from the document it replaces.
                if (remote != null && base != null) {
                    mergePreferences(settleBase(base, sent, remote), payload, remote).also { merged ->
                        if (merged !== remote) {
                            // Stored first: the app can end before the answer arrives. This runs
                            // on Firestore's own background thread.
                            runBlocking { preferenceManager.recordSentPreferences(payload) }
                            transaction.set(ref, merged.toFirestoreMap(), SetOptions.merge())
                        }
                    }
                } else if (remote != null && remote.updatedAt >= payload.updatedAt) {
                    // Never synced here. Equal clocks are first-writer-wins, so the result is
                    // deterministic and a delayed stale write cannot overwrite a newer document.
                    remote
                } else if (remote == null && rawDoc != null && rawUpdatedAt >= payload.updatedAt) {
                    // Forward-compat guard: newer client wrote an unrecognized enum value.
                    null
                } else {
                    transaction.set(ref, payload.toFirestoreMap(), SetOptions.merge())
                    payload
                }
            }.await()
            // Signed out or switched account while the transaction ran: its result
            // belongs to the previous session.
            if (!current()) return
            // Measured against what was sent: a change made since then stays, and its own
            // timestamp brings the collector above back here.
            if (winner != null) {
                adoptRemote(winner, written = payload)
            } else {
                preferenceManager.setLastCloudSyncAt(System.currentTimeMillis())
                _syncError.value = null
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (e: Exception) {
            Log.w(TAG, "failed to write preferences", e)
            if (current()) _syncError.value = mapSyncFailure(e)
        } finally {
            if (current()) _syncing.value = false
        }
    }

    companion object {
        private const val TAG = "PreferencesCloudSync"
        const val SYNC_ERROR_PERMISSION = "permission"
        const val SYNC_ERROR_NETWORK = "network"
        const val SYNC_ERROR_GENERIC = "generic"
        private val VALID_LOCALES = setOf("en", "de")
        private val VALID_CURRENCIES = setOf("EUR", "USD", "GBP", "CHF")
        private val ANALYTICS_PERIOD_REGEX = Regex("^(all_time|this_month|last_month|month:[0-9]{4}-(0[1-9]|1[0-2]))$")

        // Same set as web preferencesSync.VALID_THEMES
        private val VALID_THEMES = setOf(
            "light", "dark", "system", "amoled", "midnight",
            "ocean", "forest", "sunset", "lavender", "soft_light",
        )

        /**
         * Whether a snapshot proves the preferences document is absent, so local values
         * may become the document. Only the server can say that; see the listener.
         */
        internal fun shouldCreateFromLocal(exists: Boolean, fromCache: Boolean): Boolean =
            !exists && !fromCache

        internal fun parseRemote(raw: Map<String, Any>?): SyncedPreferences? {
            if (raw == null) return null
            val locale = raw["locale"] as? String ?: return null
            val themeMode = raw["themeMode"] as? String ?: return null
            if (locale !in VALID_LOCALES) return null
            if (themeMode !in VALID_THEMES) return null
            val updatedAt = when (val v = raw["updatedAt"]) {
                is Long -> v
                is Number -> v.toLong()
                else -> 0L
            }
            val monthlyBudget = when (val v = raw["monthlyBudget"]) {
                is Number -> v.toDouble().takeIf { it > 0 }
                else -> null
            }
            // Existing cloud prefs docs predate this field — treat missing as already onboarded
            // (matches web's parseRemote), so a legacy doc never re-triggers onboarding.
            val onboardingComplete = raw["onboardingComplete"] as? Boolean ?: true
            val rawCurrency = raw["currency"] as? String
            val currency = if (rawCurrency in VALID_CURRENCIES) rawCurrency!! else "EUR"
            val rawPeriod = raw["analyticsPeriod"] as? String
            val analyticsPeriod = if (rawPeriod != null && ANALYTICS_PERIOD_REGEX.matches(rawPeriod)) {
                rawPeriod
            } else {
                "this_month"
            }

            return SyncedPreferences(
                currency = currency,
                locale = locale,
                themeMode = themeMode,
                onboardingComplete = onboardingComplete,
                dailyReminder = raw["dailyReminder"] as? Boolean ?: true,
                reminderHour = ((raw["reminderHour"] as? Number)?.toInt() ?: 19).coerceIn(0, 23),
                reminderMinute = ((raw["reminderMinute"] as? Number)?.toInt() ?: 0).coerceIn(0, 59),
                analyticsPeriod = analyticsPeriod,
                monthlyBudget = monthlyBudget,
                updatedAt = updatedAt,
            )
        }

        private fun SyncedPreferences.toFirestoreMap(): Map<String, Any?> = mapOf(
            "currency" to if (currency in VALID_CURRENCIES) currency else "EUR",
            "locale" to if (locale in VALID_LOCALES) locale else "en",
            "themeMode" to if (themeMode in VALID_THEMES) themeMode else "system",
            "onboardingComplete" to onboardingComplete,
            "dailyReminder" to dailyReminder,
            "reminderHour" to reminderHour.coerceIn(0, 23),
            "reminderMinute" to reminderMinute.coerceIn(0, 59),
            "analyticsPeriod" to if (ANALYTICS_PERIOD_REGEX.matches(analyticsPeriod)) analyticsPeriod else "this_month",
            // Rules reject a changed sub-cent budget; rounding also normalizes a legacy value.
            "monthlyBudget" to monthlyBudget?.takeIf { it > 0 }?.let(CurrencyUtils::roundAmount),
            "updatedAt" to updatedAt,
        )
    }
}
