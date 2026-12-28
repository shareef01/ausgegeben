package com.aus.ausgegeben.ui

import android.content.Context
import android.util.Log
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.aus.ausgegeben.R
import com.aus.ausgegeben.data.AppRepository
import com.aus.ausgegeben.data.MergeSettings
import com.aus.ausgegeben.data.PreferenceManager
import com.aus.ausgegeben.data.auth.AuthUser
import com.aus.ausgegeben.ui.components.*
import com.aus.ausgegeben.ui.theme.*
import com.aus.ausgegeben.util.AppHaptics
import com.aus.ausgegeben.util.BackupFormat
import com.aus.ausgegeben.util.CurrencyUtils
import com.aus.ausgegeben.util.ExportUtils
import com.aus.ausgegeben.util.ReplacePlanner
import com.aus.ausgegeben.util.RestoreUtils
import com.aus.ausgegeben.util.rememberAppHaptics
import com.aus.ausgegeben.util.runSuspendCatching
import com.google.firebase.firestore.FirebaseFirestoreException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

private fun mapReplaceErrorMessage(context: Context, error: Throwable?): String {
    val msg = error?.message.orEmpty()
    return when {
        isFirestoreAtCapacity(error) -> context.getString(R.string.settings_firestore_at_capacity)
        msg == "SNAPSHOT_TOO_LARGE" -> context.getString(R.string.settings_snapshot_too_large)
        msg.startsWith("SNAPSHOT_UNSUPPORTED_") -> context.getString(R.string.settings_snapshot_unsupported)
        msg.startsWith("SNAPSHOT_SOURCE_COUNT_MISMATCH:") -> context.getString(R.string.settings_snapshot_incomplete)
        msg.contains("AUTH_ACCOUNT_CHANGED") -> context.getString(R.string.settings_restore_auth_changed)
        msg.contains("EMAIL_NOT_VERIFIED") -> context.getString(R.string.auth_verify_required)
        msg.contains("CONFLICT") -> context.getString(R.string.settings_restore_conflict)
        msg.startsWith("CATEGORY_BUSY") -> context.getString(R.string.settings_restore_category_busy)
        msg.contains("FINGERPRINT_MISMATCH") -> context.getString(R.string.settings_replace_fingerprint_mismatch)
        else -> context.getString(R.string.settings_replace_incomplete)
    }
}

private fun isFirestoreAtCapacity(error: Throwable?) =
    (error as? FirebaseFirestoreException)?.code == FirebaseFirestoreException.Code.RESOURCE_EXHAUSTED

/**
 * Backup export, restore (merge) and Replace on the Settings screen. Moved out of
 * SettingsScreen.kt: the state that was local `remember` vars is now this holder's
 * properties (same names, same `mutableStateOf` values), and the moved handlers, banner
 * and dialogs run inside `with(state)`, so their bodies are unchanged. SettingsScreen
 * places the banner item and the dialogs where they were.
 */
internal class SettingsBackupState {
    lateinit var repository: AppRepository
    lateinit var preferenceManager: PreferenceManager
    lateinit var context: Context
    lateinit var scope: CoroutineScope
    lateinit var haptics: AppHaptics
    lateinit var currentUserState: State<AuthUser?>
    val currentUser: AuthUser? get() = currentUserState.value
    var onShowMessage: (String) -> Unit = {}
    var onRequestSignIn: () -> Unit = {}
    var exportBackup: () -> Unit = {}
    var onRestoreBackup: () -> Unit = {}
    var onReplaceBackup: () -> Unit = {}

    var showRestoreConfirm by mutableStateOf(false)
    var pendingRestore by mutableStateOf<Pair<BackupFormat.ParsedBackup, BackupFormat.BackupSummary>?>(null)
    var pendingRestoreUid by mutableStateOf<String?>(null)
    var pendingRestoreSettings by mutableStateOf<MergeSettings?>(null)
    /** The user's answer when the file is in another currency than their account. */
    var restoreUseFileSettings by mutableStateOf(false)
    var isRestoring by mutableStateOf(false)
    var showReplaceConfirm by mutableStateOf(false)
    var pendingReplace by mutableStateOf<Triple<BackupFormat.ParsedBackup, BackupFormat.BackupSummary, ReplacePlanner.ReplacePlan>?>(null)
    var pendingReplaceUid by mutableStateOf<String?>(null)
    var isReplacing by mutableStateOf(false)
    var unresolvedOp by mutableStateOf<ReplacePlanner.RestoreOperationDoc?>(null)
    var isResumeMode by mutableStateOf(false)
    private var unresolvedOpUid: String? = null

    /**
     * Re-reads the unfinished-restore marker. The read fails when the device is offline and
     * the marker isn't cached; that used to crash Settings on open. On failure keep what we
     * last knew for this user (nothing, for a different user) and try again next time.
     */
    suspend fun refreshUnresolvedOp(uid: String?) {
        runSuspendCatching { repository.getRestoreOperation(uid) }
            .onSuccess { unresolvedOp = it?.takeUnless { operation -> operation.dismissed } }
            .onFailure { e ->
                Log.w("SettingsBackup", "unfinished-restore check failed", e)
                if (uid != unresolvedOpUid) unresolvedOp = null
            }
        unresolvedOpUid = uid
    }
}

@Composable
internal fun rememberSettingsBackupState(
    repository: AppRepository,
    preferenceManager: PreferenceManager,
    currentUserState: State<AuthUser?>,
    onShowMessage: (String) -> Unit,
    onRequestSignIn: () -> Unit,
): SettingsBackupState {
    val state = remember { SettingsBackupState() }
    state.repository = repository
    state.preferenceManager = preferenceManager
    state.context = LocalContext.current
    state.scope = rememberCoroutineScope()
    state.haptics = rememberAppHaptics()
    state.currentUserState = currentUserState
    state.onShowMessage = onShowMessage
    state.onRequestSignIn = onRequestSignIn
    with(state) {
        LaunchedEffect(currentUser?.uid) {
            refreshUnresolvedOp(currentUser?.uid)
        }

        fun exportBackup() {
            scope.launch {
                val result = ExportUtils.exportBackupJson(context, repository, preferenceManager)
                if (result.success) haptics.success() else haptics.light()
                onShowMessage(
                    context.getString(
                        when {
                            !result.success -> R.string.settings_export_failed
                            result.exceedsAutomaticRestoreLimit -> R.string.settings_export_backup_oversize
                            else -> R.string.settings_export_backup_ok
                        },
                    ),
                )
            }
        }

        val restoreLauncher = rememberLauncherForActivityResult(
            contract = ActivityResultContracts.OpenDocument()
        ) { uri: android.net.Uri? ->
            if (uri == null) return@rememberLauncherForActivityResult
            val uid = currentUser?.uid
            if (uid == null) {
                onShowMessage(context.getString(R.string.settings_sign_in))
                return@rememberLauncherForActivityResult
            }
            scope.launch {
                val result = withContext(Dispatchers.IO) {
                    RestoreUtils.readAndValidateBackupUri(context.contentResolver, uri)
                }
                when (result) {
                    is RestoreUtils.ReadResult.Success -> {
                        val settings = repository.readMergeSettings(result.backup, uid).getOrElse { error ->
                            haptics.light()
                            onShowMessage(
                                context.getString(
                                    if (isFirestoreAtCapacity(error)) R.string.settings_firestore_at_capacity
                                    else R.string.settings_restore_failed,
                                ),
                            )
                            return@launch
                        }
                        pendingRestoreSettings = settings
                        restoreUseFileSettings = false
                        pendingRestore = result.backup to result.summary
                        pendingRestoreUid = uid
                        showRestoreConfirm = true
                    }
                    is RestoreUtils.ReadResult.FileTooLarge -> {
                        haptics.light()
                        onShowMessage(context.getString(R.string.settings_restore_file_too_large))
                    }
                    is RestoreUtils.ReadResult.InvalidJson,
                    is RestoreUtils.ReadResult.ValidationError,
                    is RestoreUtils.ReadResult.IoError -> {
                        haptics.light()
                        onShowMessage(context.getString(R.string.settings_restore_invalid))
                    }
                }
            }
        }

        fun onRestoreBackup() {
            if (currentUser == null) {
                onShowMessage(context.getString(R.string.settings_sign_in))
                onRequestSignIn()
                return
            }
            restoreLauncher.launch(arrayOf("application/json", "text/plain", "application/octet-stream", "*/*"))
        }

        val replaceLauncher = rememberLauncherForActivityResult(
            contract = ActivityResultContracts.OpenDocument()
        ) { uri: android.net.Uri? ->
            if (uri == null) {
                isResumeMode = false
                return@rememberLauncherForActivityResult
            }
            val uid = currentUser?.uid
            if (uid == null) {
                isResumeMode = false
                onShowMessage(context.getString(R.string.settings_sign_in))
                return@rememberLauncherForActivityResult
            }
            scope.launch {
                val result = withContext(Dispatchers.IO) {
                    RestoreUtils.readAndValidateBackupUri(context.contentResolver, uri)
                }
                when (result) {
                    is RestoreUtils.ReadResult.Success -> {
                        if (isResumeMode && unresolvedOp != null) {
                            val fp = withContext(Dispatchers.Default) {
                                ReplacePlanner.computeBackupFingerprint(result.backup)
                            }
                            val legacyFp = withContext(Dispatchers.Default) {
                                ReplacePlanner.computeLegacyBackupFingerprint(result.backup)
                            }
                            if (fp != unresolvedOp!!.backupFingerprint && legacyFp != unresolvedOp!!.backupFingerprint) {
                                isResumeMode = false
                                haptics.light()
                                onShowMessage(context.getString(R.string.settings_replace_fingerprint_mismatch))
                                return@launch
                            }
                            isReplacing = true
                            try {
                                val res = repository.resumeReplace(unresolvedOp!!, result.backup, uid)
                                if (res.isSuccess) {
                                    haptics.success()
                                    onShowMessage(context.getString(R.string.settings_replace_success))
                                } else {
                                    haptics.light()
                                    onShowMessage(mapReplaceErrorMessage(context, res.exceptionOrNull()))
                                }
                                refreshUnresolvedOp(uid)
                            } finally {
                                isReplacing = false
                                isResumeMode = false
                            }
                            return@launch
                        }

                        val planRes = repository.planReplace(result.backup)
                        if (planRes.isFailure) {
                            haptics.light()
                            onShowMessage(mapReplaceErrorMessage(context, planRes.exceptionOrNull()))
                            return@launch
                        }
                        val plan = planRes.getOrThrow()
                        if (plan.conflicts.isNotEmpty()) {
                            haptics.light()
                            onShowMessage(context.getString(R.string.settings_restore_conflict))
                            return@launch
                        }

                        pendingReplace = Triple(result.backup, result.summary, plan)
                        pendingReplaceUid = uid
                        showReplaceConfirm = true
                    }
                    is RestoreUtils.ReadResult.FileTooLarge -> {
                        isResumeMode = false
                        haptics.light()
                        onShowMessage(context.getString(R.string.settings_restore_file_too_large))
                    }
                    is RestoreUtils.ReadResult.InvalidJson,
                    is RestoreUtils.ReadResult.ValidationError,
                    is RestoreUtils.ReadResult.IoError -> {
                        isResumeMode = false
                        haptics.light()
                        onShowMessage(context.getString(R.string.settings_restore_invalid))
                    }
                }
            }
        }

        fun onReplaceBackup() {
            if (currentUser == null) {
                onShowMessage(context.getString(R.string.settings_sign_in))
                onRequestSignIn()
                return
            }
            replaceLauncher.launch(arrayOf("application/json", "text/plain", "application/octet-stream", "*/*"))
        }

        state.exportBackup = ::exportBackup
        state.onRestoreBackup = ::onRestoreBackup
        state.onReplaceBackup = ::onReplaceBackup
    }
    return state
}

/** The unfinished-Replace banner, as an item at the top of the Settings list. */
internal fun LazyListScope.unfinishedReplacementBannerItem(state: SettingsBackupState) {
    with(state) {
        if (unresolvedOp != null &&
            unresolvedOp!!.phase != ReplacePlanner.RestorePhase.COMPLETED &&
            unresolvedOp!!.phase != ReplacePlanner.RestorePhase.ROLLED_BACK
        ) {
            item {
                UnfinishedReplacementBanner(
                    op = unresolvedOp!!,
                    onResume = {
                        isResumeMode = true
                        onReplaceBackup()
                    },
                    onRollback = {
                        scope.launch {
                            val uid = currentUser?.uid ?: return@launch
                            val op = unresolvedOp ?: return@launch
                            isReplacing = true
                            try {
                                val res = repository.rollbackReplace(op, uid)
                                if (res.isSuccess) {
                                    haptics.success()
                                    onShowMessage(context.getString(
                                        if (ReplacePlanner.canCancelSnapshotCapture(op)) R.string.settings_replace_cancel_success
                                        else R.string.settings_replace_rollback_success,
                                    ))
                                } else {
                                    haptics.light()
                                    onShowMessage(
                                        context.getString(
                                            R.string.settings_replace_rollback_failed,
                                            mapReplaceErrorMessage(context, res.exceptionOrNull()),
                                        ),
                                    )
                                }
                                refreshUnresolvedOp(uid)
                            } finally {
                                isReplacing = false
                            }
                        }
                    },
                    onDismiss = {
                        scope.launch {
                            val uid = currentUser?.uid ?: return@launch
                            repository.dismissCompletedOperation(uid)
                            unresolvedOp = null
                        }
                    },
                    busy = isReplacing,
                    modifier = Modifier.padding(horizontal = AppSpacing.md, vertical = AppSpacing.xs),
                )
            }
        }
    }
}

/**
 * What happens to the currency and budget of an account that already has transactions (web
 * parity). No amount is converted, so with two currencies either side ends up relabelled:
 * ask (FIN-002).
 */
@Composable
private fun MergeMoneySettings(
    file: BackupFormat.BackupSummary,
    mine: MergeSettings,
    useFile: Boolean,
    enabled: Boolean,
    onChange: (Boolean) -> Unit,
) {
    @Composable
    fun budget(amount: Double?, currency: String) =
        amount?.let { CurrencyUtils.formatAmount(it, currency) } ?: stringResource(R.string.settings_monthly_limit_not_set)

    val style = MaterialTheme.typography.bodyMedium
    val color = MaterialTheme.colorScheme.onSurface
    if (file.currency == mine.currency) {
        Text(
            stringResource(R.string.settings_restore_keeps_settings, mine.currency, budget(mine.monthlyBudget, mine.currency)),
            style = style, color = color,
        )
        return
    }
    Text(stringResource(R.string.settings_restore_currency_differs, file.currency, mine.currency), style = style, color = color)
    IosSegmentedControl(
        options = listOf(
            stringResource(R.string.settings_restore_keep_currency, mine.currency),
            stringResource(R.string.settings_restore_use_currency, file.currency),
        ),
        selectedIndex = if (useFile) 1 else 0,
        onSelected = { if (enabled) onChange(it == 1) },
    )
    Text(
        if (useFile) {
            stringResource(R.string.settings_restore_use_currency_effect, file.currency, budget(file.monthlyBudget, file.currency))
        } else {
            stringResource(R.string.settings_restore_keep_currency_effect, mine.currency, budget(mine.monthlyBudget, mine.currency))
        },
        style = style, color = color,
    )
}

/** The restore and Replace confirmation dialogs. */
@Composable
internal fun SettingsBackupDialogs(state: SettingsBackupState) {
    with(state) {
        if (showRestoreConfirm && pendingRestore != null) {
            val (backup, summary) = pendingRestore!!
            AppAlertDialog(
                onDismissRequest = {
                    if (!isRestoring) {
                        showRestoreConfirm = false
                        pendingRestore = null
                        pendingRestoreUid = null
                    }
                },
                title = {
                    Text(
                        text = stringResource(R.string.settings_restore_backup_title),
                        style = MaterialTheme.typography.titleMedium,
                    )
                },
                text = {
                    Column(
                        modifier = Modifier.verticalScroll(rememberScrollState()),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        AppDialogBodyText(stringResource(R.string.settings_restore_backup_explain))
                        Spacer(Modifier.height(4.dp))
                        Text(
                            stringResource(
                                R.string.settings_restore_backup_summary,
                                pluralStringResource(R.plurals.count_transactions, summary.expenseCount, summary.expenseCount),
                                pluralStringResource(R.plurals.count_categories, summary.categoryCount, summary.categoryCount),
                                summary.currency
                            ),
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurface,
                        )
                        if (summary.schemaVersion == 1) Text(stringResource(R.string.category_budget_v1))
                        val mine = pendingRestoreSettings
                        if (mine?.inUse == true) {
                            MergeMoneySettings(summary, mine, restoreUseFileSettings, enabled = !isRestoring) { restoreUseFileSettings = it }
                        } else if (summary.monthlyBudget != null) {
                            Text(
                                stringResource(
                                    R.string.settings_restore_backup_budget,
                                    CurrencyUtils.formatAmount(summary.monthlyBudget, summary.currency)
                                ),
                                style = MaterialTheme.typography.bodySmall,
                                color = readableSecondaryColor(),
                            )
                        }
                    }
                },
                confirmButton = {
                    AppButton(
                        enabled = !isRestoring,
                        onClick = {
                            val targetUid = pendingRestoreUid
                            if (targetUid == null || currentUser?.uid != targetUid) {
                                showRestoreConfirm = false
                                pendingRestore = null
                                pendingRestoreUid = null
                                haptics.light()
                                onShowMessage(context.getString(R.string.settings_restore_auth_changed))
                                return@AppButton
                            }
                            isRestoring = true
                            scope.launch {
                                try {
                                    val result = repository.restoreBackup(backup, targetUid, useFileSettings = restoreUseFileSettings)
                                    isRestoring = false
                                    showRestoreConfirm = false
                                    pendingRestore = null
                                    pendingRestoreUid = null
                                    result.onSuccess { restored ->
                                        haptics.success()
                                        onShowMessage(
                                            context.getString(
                                                R.string.settings_restore_success,
                                                context.resources.getQuantityString(
                                                    R.plurals.count_transactions,
                                                    restored.expensesRestored,
                                                    restored.expensesRestored,
                                                ),
                                                context.resources.getQuantityString(
                                                    R.plurals.count_categories,
                                                    restored.categoriesRestored,
                                                    restored.categoriesRestored,
                                                ),
                                            )
                                        )
                                    }.onFailure { ex ->
                                        haptics.light()
                                        val msg = when {
                                            isFirestoreAtCapacity(ex) ->
                                                context.getString(R.string.settings_firestore_at_capacity)
                                            ex.message?.contains("CONFLICT") == true ->
                                                context.getString(R.string.settings_restore_conflict)
                                            ex.message?.startsWith("CATEGORY_BUSY") == true ->
                                                context.getString(R.string.settings_restore_category_busy)
                                            else -> context.getString(R.string.settings_restore_failed)
                                        }
                                        onShowMessage(msg)
                                    }
                                } catch (cancelled: CancellationException) {
                                    isRestoring = false
                                    throw cancelled
                                } catch (e: Exception) {
                                    isRestoring = false
                                    showRestoreConfirm = false
                                    pendingRestore = null
                                    pendingRestoreUid = null
                                    haptics.light()
                                    onShowMessage(mapReplaceErrorMessage(context, e))
                                }
                            }
                        },
                    ) {
                        Text(
                            stringResource(
                                if (isRestoring) R.string.state_loading
                                else R.string.settings_restore_backup_action
                            )
                        )
                    }
                },
                dismissButton = {
                    AppTextButton(
                        enabled = !isRestoring,
                        onClick = {
                            showRestoreConfirm = false
                            pendingRestore = null
                            pendingRestoreUid = null
                        },
                        text = stringResource(R.string.action_cancel),
                        contentColor = MaterialTheme.colorScheme.onSurface,
                    )
                },
            )
        }

        if (showReplaceConfirm && pendingReplace != null) {
            val (backup, summary, plan) = pendingReplace!!
            AppAlertDialog(
                onDismissRequest = {
                    if (!isReplacing) {
                        showReplaceConfirm = false
                        pendingReplace = null
                        pendingReplaceUid = null
                    }
                },
                title = {
                    Text(
                        text = stringResource(R.string.settings_replace_backup_title),
                        style = MaterialTheme.typography.titleMedium,
                    )
                },
                text = {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        AppDialogBodyText(stringResource(R.string.settings_replace_backup_explain))
                        Spacer(Modifier.height(4.dp))
                        Text(
                            stringResource(
                                R.string.settings_replace_backup_preflight,
                                plan.counts.backupExpenseCount,
                                plan.counts.backupCategoryCount,
                                plan.counts.categoriesToUpsertCount,
                                plan.counts.categoriesPreservedCount,
                            ),
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurface,
                        )
                    }
                },
                confirmButton = {
                    AppButton(
                        enabled = !isReplacing,
                        onClick = {
                            val targetUid = pendingReplaceUid
                            if (targetUid == null || currentUser?.uid != targetUid) {
                                showReplaceConfirm = false
                                pendingReplace = null
                                pendingReplaceUid = null
                                haptics.light()
                                onShowMessage(context.getString(R.string.settings_restore_auth_changed))
                                return@AppButton
                            }
                            isReplacing = true
                            scope.launch {
                                try {
                                    val result = repository.executeReplace(backup, targetUid)
                                    isReplacing = false
                                    showReplaceConfirm = false
                                    pendingReplace = null
                                    pendingReplaceUid = null
                                    if (result.isSuccess) {
                                        haptics.success()
                                        onShowMessage(context.getString(R.string.settings_replace_success))
                                        refreshUnresolvedOp(targetUid)
                                    } else {
                                        haptics.light()
                                        onShowMessage(mapReplaceErrorMessage(context, result.exceptionOrNull()))
                                        refreshUnresolvedOp(targetUid)
                                    }
                                } catch (cancelled: CancellationException) {
                                    isReplacing = false
                                    throw cancelled
                                } catch (e: Exception) {
                                    isReplacing = false
                                    showReplaceConfirm = false
                                    pendingReplace = null
                                    pendingReplaceUid = null
                                    haptics.light()
                                    onShowMessage(mapReplaceErrorMessage(context, e))
                                    refreshUnresolvedOp(targetUid)
                                }
                            }
                        },
                    ) {
                        Text(
                            stringResource(
                                if (isReplacing) R.string.state_loading
                                else R.string.settings_replace_backup_action
                            )
                        )
                    }
                },
                dismissButton = {
                    AppTextButton(
                        enabled = !isReplacing,
                        onClick = {
                            showReplaceConfirm = false
                            pendingReplace = null
                            pendingReplaceUid = null
                        },
                        text = stringResource(R.string.action_cancel),
                        contentColor = MaterialTheme.colorScheme.onSurface,
                    )
                },
            )
        }
    }
}
