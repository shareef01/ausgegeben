package com.aus.ausgegeben.data

import android.content.Context
import android.util.Log
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.MutablePreferences
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.emptyPreferences
import androidx.datastore.preferences.core.intPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.core.stringSetPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import java.io.IOException
import com.aus.ausgegeben.data.entity.Expense
import com.aus.ausgegeben.ui.theme.ThemeMode
import com.aus.ausgegeben.util.AnalyticsPeriod
import com.aus.ausgegeben.util.ExportUtils
import dagger.hilt.android.qualifiers.ApplicationContext
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import javax.inject.Inject
import javax.inject.Singleton
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.security.MessageDigest

// internal for tests (seeding pre-migration legacy state); production code must go
// through PreferenceManager, never this store directly.
internal val Context.dataStore: DataStore<Preferences> by preferencesDataStore(name = "settings")

@Singleton
class PreferenceManager @Inject constructor(
    @ApplicationContext context: Context,
) : TransactionPreferences {
    // Always pin DataStore to the application context — callers often pass an Activity.
    private val context = context.applicationContext
    private val crypto = PrefsCrypto()

    private object PreferencesKeys {
        val CURRENCY = stringPreferencesKey("currency")
        val DARK_MODE = booleanPreferencesKey("dark_mode")
        val THEME_MODE = stringPreferencesKey("theme_mode")
        val ONBOARDING_COMPLETE = stringPreferencesKey("onboarding_complete_enc")
        val DAILY_REMINDER = stringPreferencesKey("daily_reminder_enc")
        val REMINDER_HOUR = stringPreferencesKey("reminder_hour_enc")
        val REMINDER_MINUTE = stringPreferencesKey("reminder_minute_enc")
        val ANALYTICS_PERIOD = stringPreferencesKey("analytics_period")
        val MONTHLY_BUDGET = stringPreferencesKey("monthly_budget")
        val LAST_CLOUD_SYNC_AT = stringPreferencesKey("last_cloud_sync_at")
        val LANGUAGE = stringPreferencesKey("language")
        /** LWW clock shared with web (`users/{uid}/settings/preferences.updatedAt`). */
        val PREFERENCES_UPDATED_AT = stringPreferencesKey("preferences_updated_at")
        /** The account whose cloud preferences these local values were last synced with. */
        val PREFERENCES_BOUND_UID = stringPreferencesKey("preferences_bound_uid_enc")
        /** The account's document as last seen here; local changes are measured against it. */
        val PREFERENCES_BASE = stringPreferencesKey("preferences_base_enc")
        /** Settings sent from here whose outcome is not known; see [settleBase]. */
        val PREFERENCES_SENT = stringPreferencesKey("preferences_sent_enc")
        /** [BackupReminder] by account; outlives sign-out, so that a sign-in does not ask again. */
        val BACKUP_REMINDERS = stringPreferencesKey("backup_reminders_enc")
        /**
         * Durable journal of EVERY unresolved submission attempt (DATA-2). Members are
         * sealed `operationId|createdAt[|content]` blobs — the set key itself carries no user
         * data, only opaque ciphertexts.
         */
        val PENDING_EXPENSE_OPERATIONS = stringSetPreferencesKey("pending_expense_operations_enc")
        val PENDING_EXPENSE_OWNER = stringPreferencesKey("pending_expense_owner_key")
        // Legacy single-slot journal keys (pre-DATA-2); migrated into the set above on
        // the first journal access so an upgraded install keeps its pending state.
        val PENDING_EXPENSE_OPERATION_ID = stringPreferencesKey("pending_expense_operation_id_enc")
        val PENDING_EXPENSE_CREATED_AT = stringPreferencesKey("pending_expense_created_at_enc")
        // Legacy plaintext keys (migrated into sealed blobs on first read/write).
        val LEGACY_ONBOARDING = booleanPreferencesKey("onboarding_complete")
        val LEGACY_DAILY_REMINDER = booleanPreferencesKey("daily_reminder")
        val LEGACY_REMINDER_HOUR = intPreferencesKey("reminder_hour")
        val LEGACY_REMINDER_MINUTE = intPreferencesKey("reminder_minute")
        // Local-device-only accessibility & privacy preferences (never synced to Firestore).
        val HIGH_CONTRAST = booleanPreferencesKey("high_contrast_local")
        val PRIVACY_MODE = booleanPreferencesKey("privacy_mode_local")
    }

    private fun Preferences.sealedString(key: Preferences.Key<String>, default: String): String =
        crypto.open(this[key]) ?: default

    private fun Preferences.sealedBoolean(
        key: Preferences.Key<String>,
        legacy: Preferences.Key<Boolean>,
        default: Boolean,
    ): Boolean {
        this[key]?.let { return crypto.openBoolean(it, default) }
        return this[legacy] ?: default
    }

    private fun Preferences.sealedInt(
        key: Preferences.Key<String>,
        legacy: Preferences.Key<Int>,
        default: Int,
    ): Int {
        this[key]?.let { return crypto.openInt(it, default) }
        return this[legacy] ?: default
    }

    // Strict variants for [snapshotSyncedPreferences]: a present-but-unreadable sealed
    // value must THROW, not silently become its default — the snapshot is pushed to the
    // cloud, where a defaulted value would overwrite the user's real synced data
    // (STOR-2). Display-facing flows keep using the lenient variants above.

    private fun Preferences.strictSealedString(key: Preferences.Key<String>, default: String): String {
        val stored = this[key] ?: return default
        return crypto.openStrict(stored) ?: default
    }

    private fun Preferences.strictSealedBoolean(
        key: Preferences.Key<String>,
        legacy: Preferences.Key<Boolean>,
        default: Boolean,
    ): Boolean {
        this[key]?.let { return crypto.openBooleanStrict(it, default) }
        return this[legacy] ?: default
    }

    private fun Preferences.strictSealedInt(
        key: Preferences.Key<String>,
        legacy: Preferences.Key<Int>,
        default: Int,
    ): Int {
        this[key]?.let { return crypto.openIntStrict(it, default) }
        return this[legacy] ?: default
    }

    private fun dataFlow(): Flow<Preferences> = context.dataStore.data
        .catch { exception ->
            if (exception is IOException) emit(emptyPreferences()) else throw exception
        }

    val languageFlow: Flow<String> = dataFlow().map { it[PreferencesKeys.LANGUAGE] ?: "en" }

    override val currencyFlow: Flow<String> = dataFlow().map { prefs ->
        val raw = prefs.sealedString(PreferencesKeys.CURRENCY, "EUR")
        if (raw in com.aus.ausgegeben.util.CurrencyUtils.supportedCurrencies) raw else "EUR"
    }

    val themeModeFlow: Flow<ThemeMode> = dataFlow().map { preferences ->
        preferences[PreferencesKeys.THEME_MODE]?.let { ThemeMode.fromStorageKey(it) }
            ?: when (preferences[PreferencesKeys.DARK_MODE]) {
                false -> ThemeMode.LIGHT
                true -> ThemeMode.DARK
                null -> ThemeMode.SYSTEM
            }
    }

    val onboardingCompleteFlow: Flow<Boolean> = dataFlow().map { preferences ->
        preferences.sealedBoolean(
            PreferencesKeys.ONBOARDING_COMPLETE,
            PreferencesKeys.LEGACY_ONBOARDING,
            false,
        )
    }

    val dailyReminderFlow: Flow<Boolean> = dataFlow().map { preferences ->
        preferences.sealedBoolean(
            PreferencesKeys.DAILY_REMINDER,
            PreferencesKeys.LEGACY_DAILY_REMINDER,
            true,
        )
    }

    suspend fun isDailyReminderEnabled(): Boolean = dailyReminderFlow.first()

    val reminderHourFlow: Flow<Int> = dataFlow().map { preferences ->
        preferences.sealedInt(
            PreferencesKeys.REMINDER_HOUR,
            PreferencesKeys.LEGACY_REMINDER_HOUR,
            19,
        )
    }

    val reminderMinuteFlow: Flow<Int> = dataFlow().map { preferences ->
        preferences.sealedInt(
            PreferencesKeys.REMINDER_MINUTE,
            PreferencesKeys.LEGACY_REMINDER_MINUTE,
            0,
        )
    }

    override val analyticsPeriodFlow: Flow<String> = dataFlow().map { prefs ->
        prefs.sealedString(
            PreferencesKeys.ANALYTICS_PERIOD,
            AnalyticsPeriod.THIS_MONTH.storageKey,
        )
    }

    override val monthlyBudgetFlow: Flow<Double?> = dataFlow().map { prefs ->
        crypto.open(prefs[PreferencesKeys.MONTHLY_BUDGET])
            ?.toDoubleOrNull()
            ?.takeIf { it > 0 }
    }

    val lastCloudSyncAtFlow: Flow<Long?> = dataFlow().map { preferences ->
        crypto.open(preferences[PreferencesKeys.LAST_CLOUD_SYNC_AT])?.toLongOrNull()
    }

    val highContrastFlow: Flow<Boolean> = dataFlow().map { prefs ->
        prefs[PreferencesKeys.HIGH_CONTRAST] ?: false
    }.distinctUntilChanged()

    val privacyModeFlow: Flow<Boolean> = dataFlow().map { prefs ->
        prefs[PreferencesKeys.PRIVACY_MODE] ?: false
    }.distinctUntilChanged()

    suspend fun updateHighContrast(enabled: Boolean) {
        context.dataStore.edit { it[PreferencesKeys.HIGH_CONTRAST] = enabled }
    }

    suspend fun updatePrivacyMode(enabled: Boolean) {
        context.dataStore.edit { it[PreferencesKeys.PRIVACY_MODE] = enabled }
    }

    val preferencesUpdatedAtFlow: Flow<Long> = dataFlow()
        .map { preferences ->
            crypto.open(preferences[PreferencesKeys.PREFERENCES_UPDATED_AT])?.toLongOrNull() ?: 0L
        }
        .distinctUntilChanged()

    suspend fun preferencesUpdatedAt(): Long = preferencesUpdatedAtFlow.first()

    /** See [prefsSyncAction]: null until an account's preferences were applied or written here. */
    suspend fun preferencesBoundUid(): String? =
        crypto.open(dataFlow().first()[PreferencesKeys.PREFERENCES_BOUND_UID])

    suspend fun bindPreferencesTo(uid: String) {
        context.dataStore.edit { preferences ->
            preferences.putSealed(PreferencesKeys.PREFERENCES_BOUND_UID, uid)
        }
    }

    suspend fun reminderTime(): Pair<Int, Int> {
        val prefs = dataFlow().first()
        val hour = prefs.sealedInt(
            PreferencesKeys.REMINDER_HOUR,
            PreferencesKeys.LEGACY_REMINDER_HOUR,
            19,
        )
        val minute = prefs.sealedInt(
            PreferencesKeys.REMINDER_MINUTE,
            PreferencesKeys.LEGACY_REMINDER_MINUTE,
            0,
        )
        return hour to minute
    }

    /**
     * Build the local preference snapshot for cloud sync.
     *
     * STOR-2: this snapshot is PUSHED to the cloud, so a present-but-unreadable sealed
     * value throws [PrefsCrypto.SealedValueUnreadableException] instead of silently
     * becoming its default — pushing defaults would overwrite the user's real synced
     * data. Callers must refuse the push on that exception and surface a sync error.
     * Display-facing flows intentionally keep using the lenient variants.
     */
    suspend fun snapshotSyncedPreferences(): SyncedPreferences = dataFlow().first().syncedSnapshot()

    private fun Preferences.syncedSnapshot(): SyncedPreferences {
        val prefs = this
        val theme = prefs[PreferencesKeys.THEME_MODE]?.let { ThemeMode.fromStorageKey(it) }
            ?: when (prefs[PreferencesKeys.DARK_MODE]) {
                false -> ThemeMode.LIGHT
                true -> ThemeMode.DARK
                null -> ThemeMode.SYSTEM
            }
        return SyncedPreferences(
            currency = prefs.strictSealedString(PreferencesKeys.CURRENCY, "EUR"),
            locale = prefs[PreferencesKeys.LANGUAGE] ?: "en",
            themeMode = theme.storageKey,
            onboardingComplete = prefs.strictSealedBoolean(
                PreferencesKeys.ONBOARDING_COMPLETE,
                PreferencesKeys.LEGACY_ONBOARDING,
                false,
            ),
            dailyReminder = prefs.strictSealedBoolean(
                PreferencesKeys.DAILY_REMINDER,
                PreferencesKeys.LEGACY_DAILY_REMINDER,
                true,
            ),
            reminderHour = prefs.strictSealedInt(
                PreferencesKeys.REMINDER_HOUR,
                PreferencesKeys.LEGACY_REMINDER_HOUR,
                19,
            ),
            reminderMinute = prefs.strictSealedInt(
                PreferencesKeys.REMINDER_MINUTE,
                PreferencesKeys.LEGACY_REMINDER_MINUTE,
                0,
            ),
            analyticsPeriod = prefs.strictSealedString(
                PreferencesKeys.ANALYTICS_PERIOD,
                AnalyticsPeriod.THIS_MONTH.storageKey,
            ),
            monthlyBudget = prefs[PreferencesKeys.MONTHLY_BUDGET]?.let { stored ->
                crypto.openStrict(stored)
                    ?.toDoubleOrNull()
                    ?.takeIf { it > 0 }
            },
            updatedAt = prefs[PreferencesKeys.PREFERENCES_UPDATED_AT]?.let { stored ->
                crypto.openStrict(stored)?.toLongOrNull()
            } ?: 0L,
        )
    }

    /** See [mergePreferences]; null before the first sync since sign-in or since the update. */
    suspend fun preferencesBase(): SyncedPreferences? = dataFlow().first().storedBase()

    private fun Preferences.storedBase(): SyncedPreferences? = try {
        crypto.open(this[PreferencesKeys.PREFERENCES_BASE])?.let { syncedFromJson(JSONObject(it)) }
    } catch (_: JSONException) {
        null
    }

    private fun MutablePreferences.putBase(base: SyncedPreferences) =
        putSealed(PreferencesKeys.PREFERENCES_BASE, base.toJson().toString())

    /** Remember, before it is written, what is sent to the account; see [settleBase]. */
    suspend fun recordSentPreferences(payload: SyncedPreferences) {
        context.dataStore.edit { preferences ->
            preferences.putSent((preferences.storedSent() - payload + payload).takeLast(MAX_SENT_PREFERENCES))
        }
    }

    suspend fun sentPreferences(): List<SyncedPreferences> = dataFlow().first().storedSent()

    private fun Preferences.storedSent(): List<SyncedPreferences> = try {
        val stored = JSONArray(crypto.open(this[PreferencesKeys.PREFERENCES_SENT]) ?: "[]")
        List(stored.length()) { syncedFromJson(stored.getJSONObject(it)) }
    } catch (_: JSONException) {
        emptyList()
    }

    private fun MutablePreferences.putSent(sent: List<SyncedPreferences>) {
        if (sent.isEmpty()) {
            remove(PreferencesKeys.PREFERENCES_SENT)
        } else {
            putSealed(PreferencesKeys.PREFERENCES_SENT, JSONArray(sent.map { it.toJson() }).toString())
        }
    }

    private fun syncedFromJson(json: JSONObject) = SyncedPreferences(
        currency = json.getString("currency"),
        locale = json.getString("locale"),
        themeMode = json.getString("themeMode"),
        onboardingComplete = json.getBoolean("onboardingComplete"),
        dailyReminder = json.getBoolean("dailyReminder"),
        reminderHour = json.getInt("reminderHour"),
        reminderMinute = json.getInt("reminderMinute"),
        analyticsPeriod = json.getString("analyticsPeriod"),
        monthlyBudget = if (json.has("monthlyBudget")) json.getDouble("monthlyBudget") else null,
        updatedAt = json.getLong("updatedAt"),
    )

    private fun SyncedPreferences.toJson(): JSONObject = JSONObject()
        .put("currency", currency)
        .put("locale", locale)
        .put("themeMode", themeMode)
        .put("onboardingComplete", onboardingComplete)
        .put("dailyReminder", dailyReminder)
        .put("reminderHour", reminderHour)
        .put("reminderMinute", reminderMinute)
        .put("analyticsPeriod", analyticsPeriod)
        .putOpt("monthlyBudget", monthlyBudget)
        .put("updatedAt", updatedAt)

    /**
     * Take over the account's document without losing changes made here after [written], the
     * settings a finished write sent, or else since the document was last seen here. One edit,
     * so that a setting changed at this moment is not missed. Returns whether some of those
     * changes still have to be written.
     *
     * Throws [PrefsCrypto.SealedValueUnreadableException] when the local values cannot be read
     * and are not older than the document (STOR-2).
     */
    suspend fun adoptSyncedPreferences(remote: SyncedPreferences, written: SyncedPreferences? = null): Boolean {
        var unsent = false
        context.dataStore.edit { preferences ->
            // A snapshot can be handled after the result of a later write; every revision is higher.
            val base = preferences.storedBase()
            if (remote.updatedAt < (base?.updatedAt ?: 0L)) return@edit
            val sent = preferences.storedSent()
            val since = written ?: settleBase(base ?: remote, sent, remote)
            val merged = try {
                mergePreferences(since, preferences.syncedSnapshot(), remote)
            } catch (e: PrefsCrypto.SealedValueUnreadableException) {
                val localAt = crypto.open(preferences[PreferencesKeys.PREFERENCES_UPDATED_AT])?.toLongOrNull() ?: 0L
                if (remote.updatedAt <= localAt) throw e
                remote
            }
            unsent = merged !== remote
            preferences.putSynced(merged)
            preferences.putBase(remote)
            // A snapshot older than a write says nothing about it; the result of a later write does.
            preferences.putSent(if (written != null) emptyList() else sent.filter { it.updatedAt > remote.updatedAt })
        }
        return unsent
    }

    fun backupReminder(uid: String): Flow<BackupReminder> =
        dataFlow().map { it.backupReminders().reminderOf(uid) }.distinctUntilChanged()

    suspend fun recordBackupExported(uid: String, now: Long = System.currentTimeMillis()) =
        updateBackupReminder(uid) { BackupReminder(exportedAt = now) }

    suspend fun snoozeBackupReminder(uid: String, now: Long = System.currentTimeMillis()) =
        updateBackupReminder(uid) { it.copy(snoozedUntil = now + BACKUP_SNOOZE_MS) }

    /** Only for account deletion. */
    suspend fun clearBackupReminder(uid: String) = updateBackupReminder(uid) { null }

    private suspend fun updateBackupReminder(uid: String, change: (BackupReminder) -> BackupReminder?) {
        context.dataStore.edit { preferences ->
            val all = preferences.backupReminders()
            val changed = change(all.reminderOf(uid))
            if (changed == null) {
                all.remove(uid)
            } else {
                all.put(uid, JSONObject().putOpt("exportedAt", changed.exportedAt).put("snoozedUntil", changed.snoozedUntil))
            }
            preferences.putSealed(PreferencesKeys.BACKUP_REMINDERS, all.toString())
        }
    }

    /** Unreadable means unknown, and then the reminder comes once too often, not never. */
    private fun Preferences.backupReminders(): JSONObject = try {
        JSONObject(crypto.open(this[PreferencesKeys.BACKUP_REMINDERS]) ?: "{}")
    } catch (_: JSONException) {
        JSONObject()
    } catch (_: PrefsCrypto.SealedValueUnreadableException) {
        JSONObject()
    }

    private fun JSONObject.reminderOf(uid: String): BackupReminder = optJSONObject(uid)?.let {
        BackupReminder(it.optLong("exportedAt").takeIf { at -> at > 0 }, it.optLong("snoozedUntil"))
    } ?: BackupReminder()

    /** Apply cloud prefs without bumping updatedAt (uses remote clock). */
    suspend fun applySyncedPreferences(remote: SyncedPreferences, base: SyncedPreferences = remote) {
        context.dataStore.edit { preferences ->
            preferences.putSynced(remote)
            preferences.putBase(base)
            preferences.putSent(emptyList())
        }
    }

    private fun MutablePreferences.putSynced(remote: SyncedPreferences) {
        val mode = ThemeMode.fromStorageKey(remote.themeMode)
        val preferences = this
        preferences.putSealed(PreferencesKeys.CURRENCY, remote.currency)
        preferences[PreferencesKeys.LANGUAGE] = remote.locale
        preferences[PreferencesKeys.THEME_MODE] = mode.storageKey
        when (mode) {
            ThemeMode.LIGHT, ThemeMode.LAVENDER, ThemeMode.SOFT_LIGHT ->
                preferences[PreferencesKeys.DARK_MODE] = false
            ThemeMode.DARK, ThemeMode.AMOLED, ThemeMode.MIDNIGHT, ThemeMode.OCEAN, ThemeMode.FOREST, ThemeMode.SUNSET ->
                preferences[PreferencesKeys.DARK_MODE] = true
            ThemeMode.SYSTEM -> Unit
        }
        // Onboarding only ever moves false -> true; never let a stale/legacy remote doc re-trigger it.
        if (remote.onboardingComplete) {
            preferences.putSealedBoolean(PreferencesKeys.ONBOARDING_COMPLETE, true)
            preferences.remove(PreferencesKeys.LEGACY_ONBOARDING)
        }
        preferences.putSealedBoolean(PreferencesKeys.DAILY_REMINDER, remote.dailyReminder)
        preferences.remove(PreferencesKeys.LEGACY_DAILY_REMINDER)
        preferences.putSealedInt(
            PreferencesKeys.REMINDER_HOUR,
            remote.reminderHour.coerceIn(0, 23),
        )
        preferences.remove(PreferencesKeys.LEGACY_REMINDER_HOUR)
        preferences.putSealedInt(
            PreferencesKeys.REMINDER_MINUTE,
            remote.reminderMinute.coerceIn(0, 59),
        )
        preferences.remove(PreferencesKeys.LEGACY_REMINDER_MINUTE)
        preferences.putSealed(PreferencesKeys.ANALYTICS_PERIOD, remote.analyticsPeriod)
        if (remote.monthlyBudget == null || remote.monthlyBudget <= 0) {
            preferences.remove(PreferencesKeys.MONTHLY_BUDGET)
        } else {
            preferences.putSealed(PreferencesKeys.MONTHLY_BUDGET, remote.monthlyBudget.toString())
        }
        preferences.putSealed(
            PreferencesKeys.PREFERENCES_UPDATED_AT,
            remote.updatedAt.toString(),
        )
    }

    private fun MutablePreferences.putSealed(key: Preferences.Key<String>, plain: String) {
        this[key] = crypto.seal(plain)
    }

    private fun MutablePreferences.putSealedBoolean(key: Preferences.Key<String>, value: Boolean) {
        this[key] = crypto.sealBoolean(value)
    }

    private fun MutablePreferences.putSealedInt(key: Preferences.Key<String>, value: Int) {
        this[key] = crypto.sealInt(value)
    }

    // ---- Pending expense submission journal (DATA-2) -------------------------------
    //
    // A durable multi-entry journal of unresolved submission attempts, backed by a
    // DataStore string-set of sealed "operationId|createdAt[|content]" members. An app version
    // from before the content field cannot read a member that has one, and keeps it; so does one
    // from before edits and deletions with their members, whose content is nested. The behavioral
    // policy (append/complete/reconcile decisions) lives in [PendingExpenseJournal],
    // shared verbatim with test fakes so the two cannot drift.

    private fun Preferences.pendingExpenseEntries(): List<PendingExpenseOperation> =
        (this[PreferencesKeys.PENDING_EXPENSE_OPERATIONS] ?: emptySet()).mapNotNull { it.openJournalEntry() }

    private fun String.openJournalEntry(): PendingExpenseOperation? {
        val fields = (crypto.open(this) ?: return null).split(ENTRY_FIELD_SEPARATOR, limit = 3)
        val operationId = fields.first()
        val createdAt = fields.getOrNull(1)?.toLongOrNull() ?: return null
        if (operationId.isBlank()) return null
        val stored = fields.getOrNull(2) ?: return PendingExpenseOperation(operationId, createdAt)
        return try {
            val json = JSONObject(stored)
            val change = json.optJSONObject("change")?.let { changed ->
                val fields = changed.getJSONArray("fields")
                ExpenseChange(
                    changed.getString("documentId"),
                    deleted = changed.getBoolean("deleted"),
                    fields = (0 until fields.length()).map(fields::getString).toSet(),
                )
            }
            val values = if (change == null) json else json.getJSONObject("content")
            PendingExpenseOperation(
                operationId,
                createdAt,
                content = Expense(
                    id = change?.documentId.orEmpty(),
                    amount = values.getDouble("amount"),
                    dateMillis = values.getLong("dateMillis"),
                    categoryId = values.getString("categoryId"),
                    note = values.getString("note"),
                    transactionType = values.getString("transactionType"),
                ),
                refused = json.optBoolean("refused"),
                change = change,
            )
        } catch (_: JSONException) {
            null
        }
    }

    private fun PendingExpenseOperation.sealJournalEntry(): String {
        val values = content?.let {
            JSONObject()
                .put("amount", it.amount)
                .put("dateMillis", it.dateMillis)
                .put("categoryId", it.categoryId)
                .put("note", it.note)
                .put("transactionType", it.transactionType)
        }
        val stored = if (change == null) values else JSONObject()
            .put("content", values)
            .put(
                "change",
                JSONObject()
                    .put("documentId", change.documentId)
                    .put("deleted", change.deleted)
                    .put("fields", JSONArray(change.fields)),
            )
        stored?.put("refused", refused)
        return crypto.seal(listOfNotNull(operationId, createdAt, stored).joinToString(ENTRY_FIELD_SEPARATOR.toString()))
    }

    private fun MutablePreferences.putPendingExpenseEntries(entries: List<PendingExpenseOperation>) {
        val unreadable = (this[PreferencesKeys.PENDING_EXPENSE_OPERATIONS] ?: emptySet())
            .filter { it.openJournalEntry() == null }
        val raw = (unreadable + entries.map { it.sealJournalEntry() }).toSet()
        if (raw.isEmpty()) remove(PreferencesKeys.PENDING_EXPENSE_OPERATIONS)
        else this[PreferencesKeys.PENDING_EXPENSE_OPERATIONS] = raw
    }

    /** The legacy single-slot entry, if one is still present and readable. */
    private fun Preferences.legacyPendingExpenseEntry(): PendingExpenseOperation? {
        val operationId = crypto.open(this[PreferencesKeys.PENDING_EXPENSE_OPERATION_ID])
        if (operationId.isNullOrBlank()) return null
        // A missing/unreadable timestamp must not instantly age the entry out: give it
        // a full grace period rather than silently losing the pending state.
        val createdAt = crypto.open(this[PreferencesKeys.PENDING_EXPENSE_CREATED_AT])
            ?.toLongOrNull() ?: System.currentTimeMillis()
        return PendingExpenseOperation(operationId, createdAt)
    }

    /**
     * Normalize journal storage inside an edit: fold the legacy single-slot entry into
     * the multi-entry set while preserving its original createdAt. Unreadable
     * ciphertext is retained because a keystore failure may be temporary.
     */
    private fun MutablePreferences.normalizePendingExpenseJournal(): List<PendingExpenseOperation> {
        val raw = this[PreferencesKeys.PENDING_EXPENSE_OPERATIONS] ?: emptySet()
        val entries = raw.mapNotNull { it.openJournalEntry() }

        val legacy = legacyPendingExpenseEntry()
        if (legacy != null) {
            remove(PreferencesKeys.PENDING_EXPENSE_OPERATION_ID)
            remove(PreferencesKeys.PENDING_EXPENSE_CREATED_AT)
            if (entries.none { it.operationId == legacy.operationId }) {
                putPendingExpenseEntries(PendingExpenseJournal.append(entries, legacy))
                return entries + legacy
            }
        }
        return entries
    }

    private fun archivedJournalKey(uid: String): Preferences.Key<Set<String>> {
        val digest = MessageDigest.getInstance("SHA-256").digest(uid.toByteArray(Charsets.UTF_8))
        return stringSetPreferencesKey("pending_expense_owner_" + digest.joinToString("") { "%02x".format(it) })
    }

    private fun Preferences.activeJournalOwner(): String? =
        this[PreferencesKeys.PENDING_EXPENSE_OWNER]
            ?: crypto.open(this[PreferencesKeys.PREFERENCES_BOUND_UID])?.let { archivedJournalKey(it).name }

    private fun MutablePreferences.clearActiveJournal() {
        remove(PreferencesKeys.PENDING_EXPENSE_OPERATIONS)
        remove(PreferencesKeys.PENDING_EXPENSE_OPERATION_ID)
        remove(PreferencesKeys.PENDING_EXPENSE_CREATED_AT)
        remove(PreferencesKeys.PENDING_EXPENSE_OWNER)
    }

    private fun MutablePreferences.parkActiveJournal(key: Preferences.Key<Set<String>>) {
        normalizePendingExpenseJournal()
        val raw = this[PreferencesKeys.PENDING_EXPENSE_OPERATIONS].orEmpty()
        if (raw.isNotEmpty()) this[key] = this[key].orEmpty() + raw
        // Preserve an unreadable legacy single slot until it can be decoded.
        if (this[PreferencesKeys.PENDING_EXPENSE_OPERATION_ID] != null) {
            val legacyKey = stringSetPreferencesKey(key.name + "_legacy")
            val id = checkNotNull(this[PreferencesKeys.PENDING_EXPENSE_OPERATION_ID])
            val createdAt = this[PreferencesKeys.PENDING_EXPENSE_CREATED_AT].orEmpty()
            this[legacyKey] = this[legacyKey].orEmpty() + (id + ENTRY_FIELD_SEPARATOR + createdAt)
        }
        clearActiveJournal()
    }

    /** Move unresolved bookkeeping away from the next account's active journal. */
    suspend fun archiveExpenseJournal(uid: String) {
        context.dataStore.edit { preferences ->
            val owner = preferences.activeJournalOwner() ?: archivedJournalKey(uid).name
            preferences.parkActiveJournal(stringSetPreferencesKey(owner))
        }
    }

    private fun MutablePreferences.selectJournalOwner(key: Preferences.Key<Set<String>>) {
        val formerOwner = activeJournalOwner()
        if (formerOwner != null && formerOwner != key.name) {
            parkActiveJournal(stringSetPreferencesKey(formerOwner))
        }
        this[PreferencesKeys.PENDING_EXPENSE_OWNER] = key.name
    }

    suspend fun restoreExpenseJournal(uid: String) {
        context.dataStore.edit { preferences ->
            val key = archivedJournalKey(uid)
            preferences.selectJournalOwner(key)

            val archived = preferences[key].orEmpty()
            val unreadable = mutableSetOf<String>()
            val recovered = archived.mapNotNull { raw ->
                raw.openJournalEntry() ?: run { unreadable.add(raw); null }
            }
            if (recovered.isNotEmpty()) {
                val entries = preferences.normalizePendingExpenseJournal()
                preferences.putPendingExpenseEntries((entries + recovered).distinctBy { it.operationId })
            }
            if (unreadable.isEmpty()) preferences.remove(key) else preferences[key] = unreadable

            val legacyKey = stringSetPreferencesKey(key.name + "_legacy")
            val unreadableLegacy = mutableSetOf<String>()
            val recoveredLegacy = preferences[legacyKey].orEmpty().mapNotNull { raw ->
                val fields = raw.split(ENTRY_FIELD_SEPARATOR, limit = 2)
                val id = crypto.open(fields.first())
                if (id.isNullOrBlank() || fields.size != 2) {
                    unreadableLegacy.add(raw)
                    null
                } else {
                    val createdAt = crypto.open(fields[1])?.toLongOrNull() ?: System.currentTimeMillis()
                    PendingExpenseOperation(id, createdAt)
                }
            }
            if (recoveredLegacy.isNotEmpty()) {
                val entries = preferences.normalizePendingExpenseJournal()
                preferences.putPendingExpenseEntries((entries + recoveredLegacy).distinctBy { it.operationId })
            }
            if (unreadableLegacy.isEmpty()) preferences.remove(legacyKey)
            else preferences[legacyKey] = unreadableLegacy
        }
    }

    /** Account deletion can happen before the owner's archive has been restored. */
    suspend fun clearExpenseJournal(uid: String) {
        context.dataStore.edit { preferences ->
            val key = archivedJournalKey(uid)
            preferences.remove(key)
            preferences.remove(stringSetPreferencesKey(key.name + "_legacy"))
            val owner = preferences.activeJournalOwner()
            if (owner == null || owner == key.name) preferences.clearActiveJournal()
        }
    }

    /**
     * Mint and durably persist a fresh operation id for one explicit user submission.
     *
     * Identity here is a single submission *attempt*, never the expense's field values:
     * two transactions with identical amount/category/note/type entered seconds apart
     * are two legitimate, independent records. This always mints a new id and never
     * looks at (or is passed) the expense's field values, so two calls always identify
     * two distinct operations — see DATA-1. A genuine retry of the *same* attempt (e.g.
     * a transient-error retry still inside the same save() call) simply reuses the id
     * the caller already has; nothing here needs to be re-consulted for that case.
     *
     * The journal is multi-entry (DATA-2): beginning B never overwrites an unresolved
     * A. A single-slot journal would make A unreconcilable the moment B began, even
     * though A's write may have already landed (or may land later).
     */
    override suspend fun beginExpenseSubmission(ownerUid: String?, content: Expense?, operationId: String?): String {
        val id = operationId ?: UUID.randomUUID().toString()
        beginJournalEntry(ownerUid, PendingExpenseOperation(id, System.currentTimeMillis(), content))
        return id
    }

    /** Persist an edit or deletion of [content] before it is written; returns its operation id. */
    suspend fun beginExpenseChange(ownerUid: String, change: ExpenseChange, content: Expense): String {
        val id = UUID.randomUUID().toString()
        beginJournalEntry(ownerUid, PendingExpenseOperation(id, System.currentTimeMillis(), content, change = change))
        return id
    }

    /** The change is saved, if only on this device: earlier ones it replaces need no answer. */
    suspend fun supersedeExpenseChanges(operationId: String, newer: ExpenseChange) =
        changePendingExpenses { PendingExpenseJournal.supersede(it, operationId, newer) }

    private suspend fun beginJournalEntry(ownerUid: String?, entry: PendingExpenseOperation) {
        savesInProgress += entry.operationId
        context.dataStore.edit { preferences ->
            ownerUid?.let { preferences.selectJournalOwner(archivedJournalKey(it)) }
            val entries = preferences.normalizePendingExpenseJournal()
            preferences.putPendingExpenseEntries(PendingExpenseJournal.append(entries, entry))
        }
    }

    /**
     * Saves this process has begun and not finished. In memory on purpose: it separates a
     * save that is still being made from one a killed process left behind.
     */
    private val savesInProgress: MutableSet<String> = ConcurrentHashMap.newKeySet()

    /** The save is over, whatever its result; from here on the server's answer decides. */
    fun endExpenseSave(operationId: String) {
        savesInProgress -= operationId
    }

    private suspend fun changePendingExpenses(
        change: (List<PendingExpenseOperation>) -> List<PendingExpenseOperation>,
    ) {
        context.dataStore.edit { preferences ->
            val entries = preferences.normalizePendingExpenseJournal()
            val updated = change(entries)
            if (updated != entries) preferences.putPendingExpenseEntries(updated)
        }
    }

    override suspend fun dropExpenseContent(operationId: String) =
        changePendingExpenses { PendingExpenseJournal.dropContent(it, operationId) }

    suspend fun markExpenseRefused(operationId: String) =
        changePendingExpenses { PendingExpenseJournal.refuse(it, operationId) }

    /** [uid]'s transactions and changes on this device that the server refused, oldest first. */
    fun refusedExpenses(uid: String): Flow<List<PendingExpenseOperation>> {
        val owner = archivedJournalKey(uid).name
        return dataFlow().map { preferences ->
            if (preferences.activeJournalOwner() != owner) emptyList()
            else preferences.pendingExpenseEntries()
                .filter { it.refused && it.content != null }
                .sortedBy { it.createdAt }
        }.distinctUntilChanged()
    }

    /**
     * Find [uid]'s transactions and changes saved here that the server does not have, and mark
     * them refused (SYNC-001).
     *
     * [drained] returns once every write queued so far has been accepted or refused. The
     * order matters: a save not in progress when the set is read has either failed, which
     * dropped its content, or is part of what [drained] waits for. [onServer] must report
     * only what the server holds: null while the write is still queued here, and throw when
     * it cannot ask. Either way the entry stays as it is.
     */
    suspend fun findRefusedExpenses(
        uid: String,
        drained: suspend () -> Unit,
        onServer: suspend (PendingExpenseOperation) -> Boolean?,
    ) {
        val owner = archivedJournalKey(uid).name
        val snapshot = dataFlow().first()
        if (snapshot.activeJournalOwner() != owner) return
        val saved = snapshot.pendingExpenseEntries().filter { it.content != null }.sortedBy { it.createdAt }
        if (saved.isEmpty()) return
        val active = savesInProgress.toSet()
        drained()
        saved.filterNot { it.operationId in active }.forEach { entry ->
            val operationId = entry.operationId
            var landed = onServer(entry)
            // Just after start, [drained] can return before the SDK has loaded this user's queue.
            var attempts = 0
            while (landed == null && attempts++ < 5) {
                drained()
                landed = onServer(entry)
            }
            if (landed == null) return@forEach
            context.dataStore.edit { preferences ->
                if (preferences.activeJournalOwner() != owner) return@edit
                val entries = preferences.normalizePendingExpenseJournal()
                preferences.putPendingExpenseEntries(
                    if (landed) PendingExpenseJournal.complete(entries, operationId)
                    else PendingExpenseJournal.refuse(entries, operationId),
                )
            }
        }
    }

    /**
     * Forget exactly one submission's bookkeeping once its outcome (success or
     * otherwise) is known. A late completion of an earlier attempt never erases a
     * newer, still-unresolved operation.
     */
    override suspend fun completeExpenseSubmission(operationId: String) {
        context.dataStore.edit { preferences ->
            val entries = preferences.normalizePendingExpenseJournal()
            val updated = PendingExpenseJournal.complete(entries, operationId)
            if (updated.size != entries.size) {
                preferences.putPendingExpenseEntries(updated)
            }
        }
    }

    /**
     * Resolve pending entries left behind by a process death between a Firestore write
     * acknowledging and [completeExpenseSubmission] running.
     *
     * Every unresolved entry is enumerated (DATA-2) and asked independently — via
     * [exists] — whether that exact operation's document is already present
     * server-side. If so, the write already succeeded and the entry is only bookkeeping
     * now; it is removed. This never attempts a write itself. An entry whose write never
     * reached the server is left alone; without content it is dropped once it ages past
     * the cleanup grace period, and with content only [findRefusedExpenses] or the user
     * decides about it. Either outcome is safe: a genuinely
     * new, later submission always mints its own fresh id via [beginExpenseSubmission]
     * and can never be matched against — let alone collapsed into — a leftover entry
     * from here.
     */
    override suspend fun reconcilePendingExpenseSubmissions(exists: suspend (String) -> Boolean) =
        reconcileExpenseJournal(null, exists)

    suspend fun reconcileExpenseJournal(uid: String?, exists: suspend (String) -> Boolean) {
        val owner = uid?.let { archivedJournalKey(it).name }
        val snapshot = dataFlow().first()
        if (owner != null && snapshot.activeJournalOwner() != owner) return
        // Enumerate from the snapshot, folding in a legacy single-slot entry that no
        // edit has migrated yet, so an upgraded install's first reconciliation still
        // sees and resolves it.
        val legacy = snapshot.legacyPendingExpenseEntry()
        val pending = snapshot.pendingExpenseEntries().let { entries ->
            if (legacy != null && entries.none { it.operationId == legacy.operationId }) {
                entries + legacy
            } else {
                entries
            }
        }
            .filter { it.change == null } // Not a new document; [findRefusedExpenses] decides.
        if (pending.isEmpty()) return

        // The owner can return after the SDK has been offline for longer than the
        // legacy bookkeeping TTL. A negative server read cannot rule out its queue.
        val resolved = PendingExpenseJournal.resolvedForRemoval(
            pending, System.currentTimeMillis(), expireUnconfirmed = owner == null, exists = exists,
        )
        if (resolved.isEmpty()) return

        context.dataStore.edit { preferences ->
            if (owner != null && preferences.activeJournalOwner() != owner) return@edit
            val current = preferences.normalizePendingExpenseJournal()
            val updated = current.filterNot { entry ->
                resolved.any { it.operationId == entry.operationId }
            }
            if (updated.size != current.size) {
                preferences.putPendingExpenseEntries(updated)
            }
        }
    }

    private suspend fun touchEdit(block: MutablePreferences.() -> Unit) {
        context.dataStore.edit { preferences ->
            preferences.block()
            val previous = crypto.open(preferences[PreferencesKeys.PREFERENCES_UPDATED_AT])
                ?.toLongOrNull() ?: 0L
            val next = maxOf(System.currentTimeMillis(), previous + 1L)
            preferences.putSealed(PreferencesKeys.PREFERENCES_UPDATED_AT, next.toString())
        }
    }

    suspend fun updateCurrency(currency: String) {
        touchEdit { putSealed(PreferencesKeys.CURRENCY, currency) }
    }

    suspend fun updateThemeMode(mode: ThemeMode) {
        touchEdit {
            this[PreferencesKeys.THEME_MODE] = mode.storageKey
            when (mode) {
                ThemeMode.LIGHT, ThemeMode.LAVENDER, ThemeMode.SOFT_LIGHT ->
                    this[PreferencesKeys.DARK_MODE] = false
                ThemeMode.DARK, ThemeMode.AMOLED, ThemeMode.MIDNIGHT, ThemeMode.OCEAN, ThemeMode.FOREST, ThemeMode.SUNSET ->
                    this[PreferencesKeys.DARK_MODE] = true
                ThemeMode.SYSTEM -> Unit
            }
        }
    }

    suspend fun setOnboardingComplete() {
        touchEdit {
            putSealedBoolean(PreferencesKeys.ONBOARDING_COMPLETE, true)
            remove(PreferencesKeys.LEGACY_ONBOARDING)
        }
    }

    suspend fun updateDailyReminder(enabled: Boolean) {
        touchEdit {
            putSealedBoolean(PreferencesKeys.DAILY_REMINDER, enabled)
            remove(PreferencesKeys.LEGACY_DAILY_REMINDER)
        }
    }

    suspend fun updateReminderTime(hour: Int, minute: Int) {
        touchEdit {
            putSealedInt(PreferencesKeys.REMINDER_HOUR, hour.coerceIn(0, 23))
            putSealedInt(PreferencesKeys.REMINDER_MINUTE, minute.coerceIn(0, 59))
            remove(PreferencesKeys.LEGACY_REMINDER_HOUR)
            remove(PreferencesKeys.LEGACY_REMINDER_MINUTE)
        }
    }

    suspend fun updateAnalyticsPeriod(period: AnalyticsPeriod) {
        updateAnalyticsPeriodKey(period.storageKey)
    }

    override suspend fun updateAnalyticsPeriodKey(storageKey: String) {
        touchEdit { putSealed(PreferencesKeys.ANALYTICS_PERIOD, storageKey) }
    }

    suspend fun updateMonthlyBudget(amount: Double?) {
        touchEdit {
            if (amount == null || amount <= 0) {
                remove(PreferencesKeys.MONTHLY_BUDGET)
            } else {
                putSealed(PreferencesKeys.MONTHLY_BUDGET, amount.toString())
            }
        }
    }

    suspend fun setLastCloudSyncAt(millis: Long) {
        context.dataStore.edit { preferences ->
            preferences.putSealed(PreferencesKeys.LAST_CLOUD_SYNC_AT, millis.toString())
        }
    }

    suspend fun updateLanguage(languageCode: String) {
        touchEdit { this[PreferencesKeys.LANGUAGE] = languageCode }
    }

    /**
     * Drop account-scoped local prefs on sign-out / account deletion so the next
     * user on a shared device does not see budget or sync metadata. Theme and
     * language stay as device chrome.
     */
    suspend fun clearAccountLocalState(retainJournal: Boolean = false) {
        context.dataStore.edit { preferences ->
            preferences.remove(PreferencesKeys.MONTHLY_BUDGET)
            preferences.remove(PreferencesKeys.LAST_CLOUD_SYNC_AT)
            preferences.remove(PreferencesKeys.PREFERENCES_UPDATED_AT)
            preferences.remove(PreferencesKeys.PREFERENCES_BOUND_UID)
            preferences.remove(PreferencesKeys.PREFERENCES_BASE)
            preferences.remove(PreferencesKeys.PREFERENCES_SENT)
            preferences.remove(PreferencesKeys.CURRENCY)
            preferences.remove(PreferencesKeys.ANALYTICS_PERIOD)
            preferences.remove(PreferencesKeys.ONBOARDING_COMPLETE)
            preferences.remove(PreferencesKeys.LEGACY_ONBOARDING)
            preferences.remove(PreferencesKeys.DAILY_REMINDER)
            preferences.remove(PreferencesKeys.LEGACY_DAILY_REMINDER)
            preferences.remove(PreferencesKeys.REMINDER_HOUR)
            preferences.remove(PreferencesKeys.LEGACY_REMINDER_HOUR)
            preferences.remove(PreferencesKeys.REMINDER_MINUTE)
            preferences.remove(PreferencesKeys.LEGACY_REMINDER_MINUTE)
            // The whole pending-submission journal — new multi-entry set and any
            // legacy single-slot leftovers (DATA-2).
            if (!retainJournal) {
                preferences.clearActiveJournal()
            }
        }
        // See STOR-1: a CSV export is app-private cache, not DataStore, but this is the
        // one function both sign-out and account deletion already call to clear local
        // account state, so it closes both paths with a single edit. Best-effort: a
        // cache-delete failure here must never prevent the caller's subsequent
        // Firestore offline-cache clear from running.
        runCatching { ExportUtils.clearExportCache(context) }
            .onFailure { e -> Log.w(TAG, "clearExportCache failed", e) }
    }

    /** Ensure local LWW clock is non-zero before first cloud seed. */
    suspend fun ensurePreferencesTimestamp(): Long {
        val current = preferencesUpdatedAt()
        if (current > 0L) return current
        val now = System.currentTimeMillis()
        context.dataStore.edit { preferences ->
            preferences.putSealed(PreferencesKeys.PREFERENCES_UPDATED_AT, now.toString())
        }
        return now
    }

    companion object {
        private const val TAG = "PreferenceManager"

        /** Journal member encoding: sealed "operationId|createdAt" (UUIDs contain no '|'). */
        private const val ENTRY_FIELD_SEPARATOR = '|'

        /** More writes than this without a single answer are not worth remembering. */
        private const val MAX_SENT_PREFERENCES = 5
    }
}

/** Shared shape with web `SyncedPreferences` at users/{uid}/settings/preferences. */
data class SyncedPreferences(
    val currency: String,
    val locale: String,
    val themeMode: String,
    val onboardingComplete: Boolean,
    val dailyReminder: Boolean,
    val reminderHour: Int,
    val reminderMinute: Int,
    val analyticsPeriod: String,
    val monthlyBudget: Double?,
    val updatedAt: Long,
)
