package com.aus.ausgegeben.util

import android.content.Context
import android.content.Intent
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
    )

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
                val exportDir = File(context.cacheDir, "exports").apply { mkdirs() }
                // Drop anything a previous export left behind before writing. The file
                // name is fixed and nothing ever deleted it, so a full copy of the user's
                // financial history sat in the cache directory indefinitely after a single
                // share. App-private and allowBackup=false, so this is data residency
                // rather than exposure -- but a finance app should not keep a plaintext
                // export around for no reason.
                exportDir.listFiles()?.forEach { runCatching { it.delete() } }
                val file = File(exportDir, "ausgegeben_export.csv")
                // U+FEFF so Excel on Windows reads the file as UTF-8. Without it Excel
                // assumes the system ANSI code page and mangles every umlaut, which
                // matters because German is a first-class locale here. Written at the
                // file layer, not into the row builder, so the CSV parity tests keep
                // asserting exact bytes against the web client.
                file.writeText("\uFEFF" + (listOf(header) + rows).joinToString("\n"))

                val uri = FileProvider.getUriForFile(
                    context,
                    "${context.packageName}.fileprovider",
                    file
                )
                val intent = Intent(Intent.ACTION_SEND).apply {
                    type = "text/csv"
                    putExtra(Intent.EXTRA_STREAM, uri)
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                withContext(Dispatchers.Main) {
                    check(repository.currentRecordAccountId == owner) { "AUTH_ACCOUNT_CHANGED" }
                    context.startActivity(
                        Intent.createChooser(intent, context.getString(R.string.settings_export_csv))
                    )
                }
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
                val exportDir = File(context.cacheDir, "exports").apply { mkdirs() }
                exportDir.listFiles()?.forEach { runCatching { it.delete() } }
                val file = File(exportDir, "ausgegeben_backup.json")
                file.writeText(json, Charsets.UTF_8)
                val exceedsAutomaticRestoreLimit = file.length() > RestoreUtils.MAX_BACKUP_FILE_BYTES

                val uri = FileProvider.getUriForFile(
                    context,
                    "${context.packageName}.fileprovider",
                    file
                )
                val intent = Intent(Intent.ACTION_SEND).apply {
                    type = "application/json"
                    putExtra(Intent.EXTRA_STREAM, uri)
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                withContext(Dispatchers.Main) {
                    check(repository.currentRecordAccountId == backupUid) { "AUTH_ACCOUNT_CHANGED" }
                    val title = if (exceedsAutomaticRestoreLimit) R.string.settings_export_backup_oversize_title
                    else R.string.settings_export_backup
                    context.startActivity(Intent.createChooser(intent, context.getString(title)))
                }
                Result(success = true, exceedsAutomaticRestoreLimit = exceedsAutomaticRestoreLimit)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                Result(success = false)
            }
        }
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
    private const val EXPORT_TIMEOUT_MS = 15_000L
    // Paged server reads of a large history take longer than one listener emission.
    private const val BACKUP_TIMEOUT_MS = 60_000L

    /**
     * Deletes any CSV export left in the app-private cache (STOR-1). Neither sign-out
     * nor account deletion touched this directory before: `exportCsv` only clears a
     * *previous* export at the start of the *next* one, so a full copy of the user's
     * transaction history could outlive the account that authorized it. Call this from
     * the same place both flows already clear other local account state.
     */
    fun clearExportCache(context: Context) {
        File(context.cacheDir, "exports").deleteRecursively()
    }
}
