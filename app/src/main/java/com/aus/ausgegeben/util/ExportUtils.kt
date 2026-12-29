package com.aus.ausgegeben.util

import android.content.Context
import android.content.Intent
import android.content.IntentSender
import androidx.core.content.FileProvider
import com.aus.ausgegeben.R
import com.aus.ausgegeben.data.AppRepository
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.CancellationException
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

object ExportUtils {
    data class Result(
        val success: Boolean,
        val truncated: Boolean = false,
        /** True when the export hit the soft cap and [allowTruncated] was false. */
        val needsConfirm: Boolean = false,
        val exceedsAutomaticRestoreLimit: Boolean = false,
    ) {
        /** What to tell the user after [exportBackupJson]. */
        val backupMessage: Int
            get() = when {
                !success -> R.string.settings_export_failed
                exceedsAutomaticRestoreLimit -> R.string.settings_export_backup_oversize
                else -> R.string.settings_export_backup_ok
            }
    }

    /**
     * Build and share a CSV of expenses. When the soft cap truncates history and
     * [allowTruncated] is false, returns [Result.needsConfirm] without opening the share sheet.
     */
    suspend fun exportCsv(
        context: Context,
        repository: AppRepository,
        allowTruncated: Boolean = false,
    ): Result {
        return withContext(Dispatchers.IO) {
            try {
                val owner = repository.currentRecordAccountId ?: return@withContext Result(success = false)
                val (expenses, truncated) = withTimeoutOrNull(EXPORT_TIMEOUT_MS) {
                    repository.getExpensesForCsv(owner)
                } ?: return@withContext Result(success = false)
                if (truncated && !allowTruncated) {
                    return@withContext Result(success = false, truncated = true, needsConfirm = true)
                }
                val categories = withTimeoutOrNull(EXPORT_TIMEOUT_MS) {
                    repository.getCategoriesForBackup(owner)
                } ?: return@withContext Result(success = false)
                val categoryById = categories.associateBy { it.id }
                val dateFormat = SimpleDateFormat("yyyy-MM-dd,HH:mm", Locale.US)

                // Local wall-clock date/time with no offset column — matches web exportCsv
                // and the app's local-calendar month buckets (AUS-025).
                val header = "date,time,type,category,note,amount"
                val unknownLabel = context.getString(R.string.record_unknown_category)
                val rows = expenses.map { expense ->
                    val category = categoryById[expense.categoryId]?.name ?: unknownLabel
                    val date = dateFormat.format(Date(expense.dateMillis)).split(",")
                    listOf(
                        date[0],
                        date[1],
                        expense.transactionType,
                        category,
                        expense.note,
                        formatAmountCell(expense.amount)
                    ).joinToString(",") { csvEscape(it) }
                }

                check(repository.currentRecordAccountId == owner) { "AUTH_ACCOUNT_CHANGED" }
                // U+FEFF keeps the CSV readable in desktop spreadsheet applications.
                shareExport(
                    context, "ausgegeben_export.csv", "text/csv",
                    "\uFEFF" + (listOf(header) + rows).joinToString("\n"),
                    titleForSize = { R.string.settings_export_csv },
                ) { repository.currentRecordAccountId == owner }
                Result(success = true, truncated = truncated)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                Result(success = false)
            }
        }
    }

    /**
     * Build and share a versioned JSON backup of complete account state. Every row is
     * read from the server, as web does: the backup used to come from the capped
     * listener, so past 5,000 transactions the file left out the oldest ones (behind a
     * dialog that did not say what replace would do), and a replace restore from that
     * file then deleted them from the account.
     */
    suspend fun exportBackupJson(
        context: Context,
        repository: AppRepository,
        preferenceManager: com.aus.ausgegeben.data.PreferenceManager,
    ): Result {
        return withContext(Dispatchers.IO) {
            try {
                val backupUid = repository.currentRecordAccountId ?: error("Not signed in")
                val expenses = withTimeoutOrNull(BACKUP_TIMEOUT_MS) {
                    repository.getAllExpensesForBackup(backupUid)
                } ?: return@withContext Result(success = false)
                val categories = withTimeoutOrNull(EXPORT_TIMEOUT_MS) {
                    repository.getCategoriesForBackup(backupUid)
                } ?: return@withContext Result(success = false)

                val currency = preferenceManager.currencyFlow.first()
                val monthlyBudget = preferenceManager.monthlyBudgetFlow.first()
                val locale = preferenceManager.languageFlow.first()
                val themeMode = preferenceManager.themeModeFlow.first()
                val prefsUpdatedAt = preferenceManager.preferencesUpdatedAt()

                val prefs = BackupFormat.BackupPreferences(
                    currency = currency,
                    monthlyBudget = monthlyBudget,
                    locale = locale,
                    themeMode = themeMode.storageKey,
                    preferencesUpdatedAt = prefsUpdatedAt.takeIf { it > 0 },
                )

                val json = BackupFormat.createBackupJson(
                    preferences = prefs,
                    categories = categories,
                    expenses = expenses,
                    appVersion = com.aus.ausgegeben.BuildConfig.VERSION_NAME,
                    categoryBudgets = repository.getCategoryBudgets(backupUid, forBackup = true),
                    recurring = repository.getRecurringBackupSection(backupUid),
                )
                check(BackupFormat.validateBackupJson(json).valid) { "BACKUP_EXPORT_UNSUPPORTED_DATA" }

                check(repository.currentRecordAccountId == backupUid) { "AUTH_ACCOUNT_CHANGED" }
                val bytes = shareExport(
                    context, "ausgegeben_backup.json", "application/json", json,
                    titleForSize = { size ->
                        if (size > RestoreUtils.MAX_BACKUP_FILE_BYTES) R.string.settings_export_backup_oversize_title
                        else R.string.settings_export_backup
                    },
                    onTargetChosen = BackupSharedReceiver.sender(context, backupUid),
                ) { repository.currentRecordAccountId == backupUid }
                Result(success = true, exceedsAutomaticRestoreLimit = bytes > RestoreUtils.MAX_BACKUP_FILE_BYTES)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                Result(success = false)
            }
        }
    }

    private suspend fun shareExport(
        context: Context,
        displayName: String,
        mimeType: String,
        content: String,
        titleForSize: (Long) -> Int,
        onTargetChosen: IntentSender? = null,
        isOwner: () -> Boolean,
    ): Long {
        val file = createExportFile(context, displayName)
        var shared = false
        try {
            file.writeText(content, Charsets.UTF_8)
            val bytes = file.length()
            val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file, displayName)
            val intent = Intent(Intent.ACTION_SEND).apply {
                type = mimeType
                putExtra(Intent.EXTRA_STREAM, uri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            withContext(Dispatchers.Main) {
                check(isOwner()) { "AUTH_ACCOUNT_CHANGED" }
                context.startActivity(Intent.createChooser(intent, context.getString(titleForSize(bytes)), onTargetChosen))
                shared = true
            }
            return bytes
        } finally {
            if (!shared) file.delete()
        }
    }

    /** Give each share a separate URI while preserving the name presented to the recipient. */
    internal fun createExportFile(context: Context, displayName: String): File {
        val dir = File(context.cacheDir, "exports").apply { mkdirs() }
        val cutoff = System.currentTimeMillis() - TEMP_EXPORT_RETENTION_MS
        dir.listFiles()?.filter { it.isFile && it.lastModified() < cutoff }?.forEach { it.delete() }
        return File.createTempFile(displayName.substringBeforeLast('.') + "-", "." + displayName.substringAfterLast('.'), dir)
    }

    private fun csvEscape(value: String): String = csvEscapeField(value)

    /**
     * Two decimals rather than [Double.toString], which renders 5.0 as "5.0" and 1e9 as
     * "1.0E9" where the web client's `String(amount)` renders "5" and "1000000000" — the
     * same expense exported differently depending on which client produced the file.
     * [Locale.US] keeps the separator a dot on every device, matching the web output.
     * Kept internal so the parity contract is asserted directly rather than through
     * exportCsv, which needs a Context and a repository.
     */
    internal fun formatAmountCell(amount: Double): String =
        String.format(Locale.US, "%.2f", amount)

    internal fun csvEscapeField(value: String): String {
        // Neutralize spreadsheet formula triggers (=, +, -, @, tab, CR, LF) including leading spaces before triggers.
        val trimmedStart = value.trimStart(' ', '\t')
        val needsQuotePrefix = value.isNotEmpty() && (
            value[0] in FORMULA_TRIGGERS ||
                (trimmedStart.isNotEmpty() && trimmedStart[0] in LEADING_SPACE_TRIGGERS)
            )
        val safe = if (needsQuotePrefix) "'$value" else value
        if (safe.none { it == ',' || it == '"' || it == '\n' || it == '\r' }) return safe
        return "\"${safe.replace("\"", "\"\"")}\""
    }

    private val FORMULA_TRIGGERS = charArrayOf('=', '+', '-', '@', '\t', '\r', '\n')
    private val LEADING_SPACE_TRIGGERS = charArrayOf('=', '+', '-', '@')
    private const val TEMP_EXPORT_RETENTION_MS = 24 * 60 * 60 * 1_000L
    private const val EXPORT_TIMEOUT_MS = 15_000L
    // Paged server reads of a large history take longer than one listener emission.
    private const val BACKUP_TIMEOUT_MS = 60_000L

    /**
     * Deletes cached share files when sign-out or account deletion clears local account state.
     */
    fun clearExportCache(context: Context) {
        File(context.cacheDir, "exports").deleteRecursively()
    }
}
