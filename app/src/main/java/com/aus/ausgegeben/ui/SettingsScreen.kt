package com.aus.ausgegeben.ui

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatDelegate
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.Help
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowRight
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.toggleableState
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.Hyphens
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextObfuscationMode
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.core.os.LocaleListCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.aus.ausgegeben.R
import com.aus.ausgegeben.data.PreferenceManager
import com.aus.ausgegeben.data.PreferencesCloudSync
import com.aus.ausgegeben.data.AppRepository
import com.aus.ausgegeben.data.auth.AuthRepository
import com.aus.ausgegeben.ui.components.*
import com.aus.ausgegeben.ui.settings.*
import com.aus.ausgegeben.ui.theme.*
import com.aus.ausgegeben.util.CurrencyUtils
import com.aus.ausgegeben.util.ExportUtils
import com.aus.ausgegeben.notification.ReminderScheduler
import com.aus.ausgegeben.util.BackupFormat
import com.aus.ausgegeben.util.RestoreUtils
import com.aus.ausgegeben.util.ReplacePlanner
import com.aus.ausgegeben.util.formatRelativeTimestamp
import com.aus.ausgegeben.util.rememberAppHaptics
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
@Suppress("LocalContextGetResourceValueCall")
fun SettingsScreen(
    recurringViewModel: RecurringViewModel,
    repository: AppRepository,
    preferenceManager: PreferenceManager,
    authRepository: AuthRepository,
    authViewModel: AuthViewModel,
    syncError: String? = null,
    syncing: Boolean = false,
    onRetrySync: () -> Unit = {},
    onNavigateToCategories: () -> Unit,
    onShowMessage: (String) -> Unit,
    onRequestNotificationPermission: () -> Unit,
    onRequestSignIn: () -> Unit,
    modifier: Modifier = Modifier
) {
    val recurringCategories by repository.allCategories.collectAsStateWithLifecycle(initialValue = emptyList())
    val isWide = isWideScreen()
    val themeMode by preferenceManager.themeModeFlow.collectAsStateWithLifecycle(initialValue = ThemeMode.SYSTEM)
    val highContrast by preferenceManager.highContrastFlow.collectAsStateWithLifecycle(initialValue = false)
    val privacyMode by preferenceManager.privacyModeFlow.collectAsStateWithLifecycle(initialValue = false)
    val currency by preferenceManager.currencyFlow.collectAsStateWithLifecycle(initialValue = "EUR")
    val language by preferenceManager.languageFlow.collectAsStateWithLifecycle(initialValue = "en")
    val dailyReminder by preferenceManager.dailyReminderFlow.collectAsStateWithLifecycle(initialValue = true)
    val reminderHour by preferenceManager.reminderHourFlow.collectAsStateWithLifecycle(initialValue = 19)
    val reminderMinute by preferenceManager.reminderMinuteFlow.collectAsStateWithLifecycle(initialValue = 0)
    val monthlyBudget by preferenceManager.monthlyBudgetFlow.collectAsStateWithLifecycle(initialValue = null)
    val lastCloudSyncAt by preferenceManager.lastCloudSyncAtFlow.collectAsStateWithLifecycle(initialValue = null)

    // Reactive Auth State
    val currentUserState = authRepository.authState.collectAsStateWithLifecycle()
    val currentUser by currentUserState
    val lastBackupAt by remember(currentUser?.uid) {
        currentUser?.uid?.let { uid -> preferenceManager.backupReminder(uid).map { it.exportedAt } } ?: flowOf(null)
    }.collectAsStateWithLifecycle(initialValue = null)

    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val haptics = rememberAppHaptics()
    val deletionCoordinator = remember(repository, authRepository) {
        AccountDeletionCoordinator(repository, authRepository)
    }
    val deletionUi by deletionCoordinator.state.collectAsStateWithLifecycle()

    var showThemeSheet by remember { mutableStateOf(false) }
    var showLanguageSheet by remember { mutableStateOf(false) }
    var showCurrencySheet by remember { mutableStateOf(false) }
    var budgetDialogOwner by rememberSaveable { mutableStateOf<String?>(null) }
    var showReminderTimeDialog by remember { mutableStateOf(false) }
    var recurringSheetOwner by rememberSaveable { mutableStateOf<String?>(null) }
    var showSignOutConfirm by remember { mutableStateOf(false) }
    var showDeleteAccountConfirm by remember { mutableStateOf(false) }
    var showExportTruncatedConfirm by remember { mutableStateOf(false) }
    val backupState = rememberSettingsBackupState(
        repository = repository,
        preferenceManager = preferenceManager,
        currentUserState = currentUserState,
        onShowMessage = onShowMessage,
        onRequestSignIn = onRequestSignIn,
    )
    var deletingAccount by remember { mutableStateOf(false) }
    var deletePassword by remember { mutableStateOf("") }
    var deleteAccountError by remember { mutableStateOf<String?>(null) }

    // One read per signed-in user per composition, not per recomposition — the marker
    // only changes as a result of actions on this screen, which update the flag directly.
    LaunchedEffect(currentUser?.uid) {
        deletionCoordinator.refresh(currentUser != null)
    }

    val reminderTimeLabel = remember(reminderHour, reminderMinute) {
        "%02d:%02d".format(reminderHour, reminderMinute)
    }

    fun exportCsv() {
        scope.launch {
            val result = ExportUtils.exportCsv(context, repository)
            if (result.needsConfirm) {
                showExportTruncatedConfirm = true
                return@launch
            }
            if (result.success) haptics.success() else haptics.light()
            onShowMessage(
                context.getString(
                    when {
                        !result.success -> R.string.settings_export_failed
                        result.truncated -> R.string.settings_export_truncated
                        else -> R.string.settings_export_ok
                    },
                ),
            )
        }
    }

    Box(modifier = modifier.fillMaxSize().background(AppAurora.background())) {
        Box(modifier = Modifier.fillMaxSize().background(AppAurora.brush(center = Offset(1000f, 0f))))

        // Law: Centered Monolith constraint for large displays
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(horizontal = if (isWide) 32.dp else 0.dp),
            contentAlignment = Alignment.TopCenter
        ) {
            LazyColumn(
                modifier = Modifier
                    .fillMaxHeight()
                    .widthIn(max = 800.dp),
                contentPadding = tabScreenListBottomPadding()
            ) {
                item { ScreenTitle(title = stringResource(R.string.screen_settings)) }

                unfinishedReplacementBannerItem(backupState)

                // Above the sync banner: an unfinished deletion makes the account unusable,
                // which outranks a preferences sync failure.
                if (deletionUi.pending) {
                    item {
                        AccountDeletionPendingBanner(
                            onFinishDeleting = { showDeleteAccountConfirm = true },
                            busy = deletionUi.busy || deletingAccount,
                            modifier = Modifier.padding(horizontal = AppSpacing.md, vertical = AppSpacing.xs),
                        )
                    }
                }

                if (syncError != null) {
                    item {
                        val syncErrorText = when (syncError) {
                            PreferencesCloudSync.SYNC_ERROR_PERMISSION ->
                                stringResource(R.string.settings_sync_error_permission)
                            PreferencesCloudSync.SYNC_ERROR_NETWORK ->
                                stringResource(R.string.settings_sync_error_network)
                            else -> stringResource(R.string.settings_sync_error_firestore_missing)
                        }
                        SyncErrorBanner(
                            error = syncErrorText,
                            onRetry = onRetrySync,
                            modifier = Modifier.padding(horizontal = AppSpacing.md, vertical = AppSpacing.xs),
                        )
                    }
                }

                val appearanceSection: @Composable () -> Unit = {
                    SettingsAppearanceSection(
                        themeMode = themeMode,
                        language = language,
                        currency = currency,
                        highContrast = highContrast,
                        privacyMode = privacyMode,
                        onHighContrastChange = { checked ->
                            scope.launch { preferenceManager.updateHighContrast(checked) }
                        },
                        onPrivacyModeChange = { checked ->
                            scope.launch { preferenceManager.updatePrivacyMode(checked) }
                        },
                        onShowThemeSheet = { showThemeSheet = true },
                        onShowLanguageSheet = { showLanguageSheet = true },
                        onShowCurrencySheet = { showCurrencySheet = true },
                    )
                }
                val notificationSection: @Composable () -> Unit = {
                    SettingsNotificationSection(
                        dailyReminder = dailyReminder,
                        reminderTimeLabel = reminderTimeLabel,
                        onDailyReminderChange = { checked ->
                            if (checked) onRequestNotificationPermission()
                            scope.launch { preferenceManager.updateDailyReminder(checked) }
                        },
                        onShowReminderTimeDialog = { showReminderTimeDialog = true },
                    )
                }
                val budgetSection: @Composable () -> Unit = {
                    Column {
                    SettingsBudgetSection(
                        monthlyBudget = monthlyBudget,
                        currency = currency,
                        onShowBudgetDialog = { budgetDialogOwner = currentUser?.uid },
                    )
                    key(currentUser?.uid) { currentUser?.uid?.let { CategoryBudgetManager(repository, it, currency, monthlyBudget) } }
                    }
                }
                val accountSection: @Composable () -> Unit = {
                    SettingsAccountSection(
                        currentUser = currentUser,
                        syncing = syncing,
                        lastCloudSyncAt = lastCloudSyncAt,
                        onRetrySync = onRetrySync,
                        onRequestSignIn = onRequestSignIn,
                    )
                }
                val managementSection: @Composable () -> Unit = {
                    SettingsManagementSection(
                        onNavigateToCategories = onNavigateToCategories,
                        onOpenRecurring = {
                            if (currentUser == null) {
                                onShowMessage(context.getString(R.string.recurring_offline))
                            } else {
                                recurringSheetOwner = currentUser?.uid
                            }
                        },
                        onExportCsv = ::exportCsv,
                        onExportBackup = backupState.exportBackup,
                        onRestoreBackup = backupState.onRestoreBackup,
                        onReplaceBackup = backupState.onReplaceBackup,
                        lastBackupAt = lastBackupAt,
                    )
                }
                val aboutSection: @Composable () -> Unit = {
                    SettingsAboutSection(
                        onSupportUnavailable = {
                            onShowMessage(context.getString(R.string.settings_no_email_app))
                        },
                    )
                }

                if (isWide) {
                    item(key = "wide_sections") {
                        @OptIn(ExperimentalLayoutApi::class)
                        FlowRow(
                            modifier = Modifier.fillMaxWidth().padding(horizontal = 8.dp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            maxItemsInEachRow = 2
                        ) {
                            Box(modifier = Modifier.weight(1f)) {
                                StaggeredEntrance(index = 0) { appearanceSection() }
                            }
                            Box(modifier = Modifier.weight(1f)) {
                                StaggeredEntrance(index = 1) { notificationSection() }
                            }
                            Box(modifier = Modifier.weight(1f)) {
                                StaggeredEntrance(index = 2) { budgetSection() }
                            }
                            Box(modifier = Modifier.weight(1f)) {
                                StaggeredEntrance(index = 3) { accountSection() }
                            }
                            Box(modifier = Modifier.weight(1f)) {
                                StaggeredEntrance(index = 4) { managementSection() }
                            }
                            Box(modifier = Modifier.weight(1f)) {
                                StaggeredEntrance(index = 5) { aboutSection() }
                            }
                        }
                    }
                } else {
                    item(key = "appearance") { StaggeredEntrance(index = 0) { appearanceSection() } }
                    item(key = "notifications") { StaggeredEntrance(index = 1) { notificationSection() } }
                    item(key = "budget") { StaggeredEntrance(index = 2) { budgetSection() } }
                    item(key = "account") { StaggeredEntrance(index = 3) { accountSection() } }
                    item(key = "management") { StaggeredEntrance(index = 4) { managementSection() } }
                    item(key = "about") { StaggeredEntrance(index = 5) { aboutSection() } }
                }

                if (currentUser != null) {
                    item { Spacer(Modifier.height(AppSpacing.lg)) }
                    item {
                        StaggeredEntrance(index = 6) {
                            val signOutColor = settingsDestructiveColor()
                            AppOutlinedButton(
                                onClick = {
                                    haptics.light()
                                    showSignOutConfirm = true
                                },
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = AppSpacing.md),
                                contentColor = signOutColor,
                                borderColor = signOutColor.copy(alpha = 0.4f),
                            ) {
                                Text(
                                    text = stringResource(R.string.settings_sign_out),
                                    style = TextStyle(
                                        fontWeight = FontWeight.Bold,
                                        fontSize = 15.sp,
                                        letterSpacing = 0.5.sp,
                                    ),
                                )
                            }
                        }
                    }
                    // Deleting the account is kept apart from signing out, under its own
                    // heading and explanation, so the one irreversible action never sits in
                    // the same group as a routine one.
                    item { Spacer(Modifier.height(24.dp)) }
                    item {
                        StaggeredEntrance(index = 7) {
                            val destructiveColor = settingsDestructiveColor()
                            Column {
                                GroupedSectionLabel(text = stringResource(R.string.settings_section_danger))
                                Box(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = AppSpacing.md)
                                        .appGlassCard(RoundedCornerShape(AppRadius.card))
                                        .padding(16.dp),
                                ) {
                                    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                                        Text(
                                            text = stringResource(R.string.settings_delete_account_explain),
                                            style = MaterialTheme.typography.bodyMedium,
                                            color = readableSecondaryColor(),
                                        )
                                        AppOutlinedButton(
                                            onClick = {
                                                haptics.light()
                                                showDeleteAccountConfirm = true
                                            },
                                            enabled = !deletingAccount,
                                            modifier = Modifier.fillMaxWidth(),
                                            contentColor = destructiveColor,
                                            borderColor = destructiveColor.copy(alpha = 0.55f),
                                        ) {
                                            Text(
                                                text = stringResource(R.string.settings_delete_account),
                                                style = TextStyle(
                                                    fontWeight = FontWeight.Bold,
                                                    fontSize = 15.sp,
                                                    letterSpacing = 0.5.sp,
                                                ),
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                
                item { Spacer(Modifier.height(56.dp)) }
            }
        }
    }

    RecurringManagerSheet(
        isOpen = recurringSheetOwner != null && recurringSheetOwner == currentUser?.uid,
        onDismissRequest = { recurringSheetOwner = null },
        vm = recurringViewModel,
        categories = recurringCategories,
        owner = currentUser?.uid,
        canWrite = currentUser?.isEmailVerified == true,
        currencyCode = currency,
    )

    if (showThemeSheet) {
        ThemeSelectionSheet(
            currentMode = themeMode,
            onSelect = { mode ->
                scope.launch { preferenceManager.updateThemeMode(mode) }
                showThemeSheet = false
            },
            onDismiss = { showThemeSheet = false }
        )
    }

    if (showLanguageSheet) {
        LanguageSelectionSheet(
            currentLanguage = language,
            onSelect = { lang ->
                scope.launch { 
                    preferenceManager.updateLanguage(lang)
                    val appLocale: LocaleListCompat = LocaleListCompat.forLanguageTags(lang)
                    AppCompatDelegate.setApplicationLocales(appLocale)
                }
                showLanguageSheet = false
            },
            onDismiss = { showLanguageSheet = false }
        )
    }

    if (showCurrencySheet) {
        CurrencySelectionSheet(
            currentCurrency = currency,
            onSelect = { cur ->
                scope.launch { preferenceManager.updateCurrency(cur) }
                showCurrencySheet = false
            },
            onDismiss = { showCurrencySheet = false }
        )
    }

    if (showReminderTimeDialog) {
        ReminderTimeDialog(
            initialHour = reminderHour,
            initialMinute = reminderMinute,
            onDismiss = { showReminderTimeDialog = false },
            onConfirm = { hour, minute ->
                scope.launch {
                    preferenceManager.updateReminderTime(hour, minute)
                    if (dailyReminder) {
                        ReminderScheduler.scheduleNext(context, hour, minute)
                    }
                    onShowMessage(
                        context.getString(R.string.settings_reminder_set, "%02d:%02d".format(hour, minute)),
                    )
                }
                showReminderTimeDialog = false
            },
        )
    }

    if (budgetDialogOwner != null && budgetDialogOwner == currentUser?.uid) {
        MonthlyBudgetSheet(
            currencyCode = currency,
            currentBudget = monthlyBudget,
            onDismiss = { budgetDialogOwner = null },
            onSave = { amount ->
                scope.launch {
                    preferenceManager.updateMonthlyBudget(amount)
                    onShowMessage(
                        context.getString(
                            if (amount != null) R.string.settings_budget_set
                            else R.string.settings_budget_cleared,
                        ),
                    )
                }
                budgetDialogOwner = null
            },
        )
    }

    if (showExportTruncatedConfirm) {
        AppAlertDialog(
            onDismissRequest = { showExportTruncatedConfirm = false },
            title = {
                Text(
                    text = stringResource(R.string.settings_export_csv),
                    style = MaterialTheme.typography.titleMedium,
                )
            },
            text = {
                AppDialogBodyText(stringResource(R.string.settings_export_truncated_confirm))
            },
            confirmButton = {
                AppButton(
                    onClick = {
                        showExportTruncatedConfirm = false
                        scope.launch {
                            val result = ExportUtils.exportCsv(
                                context,
                                repository,
                                allowTruncated = true,
                            )
                            if (result.success) haptics.success() else haptics.light()
                            val msgRes = if (result.success) R.string.settings_export_truncated else R.string.settings_export_failed
                            onShowMessage(context.getString(msgRes))
                        }
                    },
                ) {
                    Text(stringResource(R.string.settings_export_truncated_continue))
                }
            },
            dismissButton = {
                AppTextButton(
                    onClick = { showExportTruncatedConfirm = false },
                    text = stringResource(R.string.action_cancel),
                    contentColor = MaterialTheme.colorScheme.onSurface,
                )
            },
        )
    }

    SettingsBackupDialogs(backupState)

    if (showSignOutConfirm) {
        AppDestructiveConfirmDialog(
            onDismissRequest = { showSignOutConfirm = false },
            confirmLabel = stringResource(R.string.settings_sign_out),
            onConfirm = {
                showSignOutConfirm = false
                authViewModel.signOut { message -> message?.let(onShowMessage) }
            },
            title = {
                Text(
                    text = stringResource(R.string.settings_sign_out),
                    style = MaterialTheme.typography.titleMedium,
                )
            },
            text = {
                AppDialogBodyText(stringResource(R.string.settings_sign_out_confirm))
            },
        )
    }

    if (showDeleteAccountConfirm) {
        AppDestructiveConfirmDialog(
            onDismissRequest = {
                if (!deletingAccount) {
                    showDeleteAccountConfirm = false
                    deletePassword = ""
                    deleteAccountError = null
                }
            },
            confirmLabel = stringResource(R.string.settings_delete_account),
            confirmEnabled = !deletingAccount && deletePassword.isNotEmpty(),
            onConfirm = {
                deletingAccount = true
                deleteAccountError = null
                val passwordToConfirm = deletePassword
                authViewModel.launchAccountDeletion(
                    run = { deletionCoordinator.deleteAccount(passwordToConfirm) },
                    onOutcome = { outcome ->
                        when (outcome) {
                            DeleteAccountOutcome.WrongPassword -> {
                                deletingAccount = false
                                deleteAccountError =
                                    context.getString(R.string.auth_error_invalid_credentials)
                            }
                            DeleteAccountOutcome.Success -> {
                                deletingAccount = false
                                showDeleteAccountConfirm = false
                                deletePassword = ""
                                onShowMessage(context.getString(R.string.settings_delete_account_ok))
                            }
                            is DeleteAccountOutcome.Closed -> {
                                deletingAccount = false
                                showDeleteAccountConfirm = false
                                deletePassword = ""
                                val msg = when (outcome.toast) {
                                    AccountDeletionToast.TOO_MANY ->
                                        R.string.settings_delete_account_too_many_attempts
                                    AccountDeletionToast.INCOMPLETE ->
                                        R.string.settings_delete_account_incomplete
                                    AccountDeletionToast.NEEDS_REAUTH ->
                                        R.string.settings_delete_account_needs_reauth
                                    AccountDeletionToast.LOCAL_DATA_REMAINS ->
                                        R.string.settings_cloud_deleted_local_data_retained
                                    else -> R.string.settings_delete_account_failed
                                }
                                onShowMessage(context.getString(msg))
                            }
                        }
                    },
                )
            },
            title = {
                Text(
                    text = stringResource(R.string.settings_delete_account),
                    style = MaterialTheme.typography.titleMedium,
                )
            },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(AppSpacing.sm)) {
                    AppDialogBodyText(stringResource(R.string.settings_delete_account_confirm))
                    val deleteFocusManager = LocalFocusManager.current
                    val deletePasswordField = rememberSyncedTextField(deletePassword) {
                        deletePassword = it
                        deleteAccountError = null
                    }
                    OutlinedSecureTextField(
                        state = deletePasswordField.state,
                        inputTransformation = deletePasswordField.inputTransformation,
                        enabled = !deletingAccount,
                        // Matches the old PasswordVisualTransformation: never reveal a character.
                        textObfuscationMode = TextObfuscationMode.Hidden,
                        keyboardOptions = KeyboardOptions(
                            keyboardType = KeyboardType.Password,
                            imeAction = ImeAction.Done,
                        ),
                        onKeyboardAction = { deleteFocusManager.clearFocus() },
                        isError = deleteAccountError != null,
                        colors = appTextFieldColors(),
                        shape = RoundedCornerShape(AppRadius.interactive),
                        label = { Text(stringResource(R.string.settings_delete_account_password)) },
                        modifier = Modifier.fillMaxWidth(),
                    )
                    deleteAccountError?.let { error ->
                        Text(
                            text = error,
                            color = financeExpenseTextColor(),
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                }
            },
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ThemeSelectionSheet(
    currentMode: ThemeMode,
    onSelect: (ThemeMode) -> Unit,
    onDismiss: () -> Unit
) {
    val themeOptions = remember { ThemeMode.entries }
    val sheetState = rememberFullSheetState()
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = appSheetContainerColor(),
        scrimColor = appSheetScrimColor(),
        contentWindowInsets = { appSheetWindowInsets() },
        dragHandle = { AppSheetDragHandle() },
        shape = AppSheetShape,
    ) {
        SelectionSheetContent(
            title = stringResource(R.string.settings_choose_theme),
            options = themeOptions,
            isSelected = { it == currentMode },
            label = { it.label() },
            icon = { mode ->
                val colors = remember(mode) { mode.getPreviewColors() }
                val brush = remember(colors) {
                    Brush.sweepGradient(
                        0.0f to colors[0],
                        0.5f to colors[1],
                        1.0f to colors[0]
                    )
                }
                Box(
                    modifier = Modifier
                        .size(24.dp)
                        .clip(CircleShape)
                        .background(brush)
                        .border(1.dp, MaterialTheme.colorScheme.outline.copy(alpha = 0.45f), CircleShape)
                )
            },
            onSelect = onSelect,
            onDismiss = onDismiss
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun LanguageSelectionSheet(
    currentLanguage: String,
    onSelect: (String) -> Unit,
    onDismiss: () -> Unit
) {
    val options = listOf("en" to stringResource(R.string.lang_english), "de" to stringResource(R.string.lang_german))
    val sheetState = rememberFullSheetState()
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = appSheetContainerColor(),
        scrimColor = appSheetScrimColor(),
        contentWindowInsets = { appSheetWindowInsets() },
        dragHandle = { AppSheetDragHandle() },
        shape = AppSheetShape,
    ) {
        SelectionSheetContent(
            title = stringResource(R.string.settings_choose_language),
            options = options,
            isSelected = { it.first == currentLanguage },
            label = { it.second },
            onSelect = { onSelect(it.first) },
            onDismiss = onDismiss
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun CurrencySelectionSheet(
    currentCurrency: String,
    onSelect: (String) -> Unit,
    onDismiss: () -> Unit
) {
    val currencies = CurrencyUtils.supportedCurrencies
    val sheetState = rememberFullSheetState()
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = appSheetContainerColor(),
        scrimColor = appSheetScrimColor(),
        contentWindowInsets = { appSheetWindowInsets() },
        dragHandle = { AppSheetDragHandle() },
        shape = AppSheetShape,
    ) {
        SelectionSheetContent(
            title = stringResource(R.string.settings_choose_currency),
            options = currencies,
            isSelected = { it == currentCurrency },
            label = { it },
            secondaryLabel = { CurrencyUtils.labelFor(it) },
            notice = stringResource(R.string.settings_currency_notice),
            onSelect = onSelect,
            onDismiss = onDismiss
        )
    }
}

@Composable
private fun <T> SelectionSheetContent(
    title: String,
    options: List<T>,
    isSelected: (T) -> Boolean,
    label: @Composable (T) -> String,
    secondaryLabel: @Composable ((T) -> String)? = null,
    icon: @Composable ((T) -> Unit)? = null,
    notice: String? = null,
    onSelect: (T) -> Unit,
    onDismiss: () -> Unit
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .sheetImeAndNavBarPadding()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = AppSpacing.base)
            .padding(bottom = AppSpacing.lg)
    ) {
        SheetHeader(title = title)
        if (notice != null) {
            Spacer(modifier = Modifier.height(8.dp))
            Text(
                text = notice,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
        }
        
        Spacer(modifier = Modifier.height(16.dp))

        Column(
            modifier = Modifier
                .fillMaxWidth()
                .selectableGroup(),
            verticalArrangement = Arrangement.spacedBy(4.dp)
        ) {
            options.forEach { option ->
                SelectionOptionRow(
                    text = label(option),
                    secondaryText = secondaryLabel?.invoke(option),
                    selected = isSelected(option),
                    icon = icon?.let { { it(option) } },
                    onClick = { onSelect(option) }
                )
            }
        }

        Spacer(modifier = Modifier.height(24.dp))

        SheetDismissButton(onClick = onDismiss)
    }
}


@Composable
private fun SelectionOptionRow(
    text: String,
    selected: Boolean,
    secondaryText: String? = null,
    icon: @Composable (() -> Unit)? = null,
    onClick: () -> Unit
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(AppRadius.interactive))
            .semantics(mergeDescendants = true) {
                role = Role.RadioButton
                this.selected = selected
            }
            .smoothClickable { onClick() }
            .padding(12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(16.dp)
    ) {
        if (icon != null) {
            icon()
        }
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = text,
                style = MaterialTheme.typography.bodyLarge,
                color = if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface
            )
            if (secondaryText != null) {
                Text(
                    text = secondaryText,
                    style = MaterialTheme.typography.bodySmall,
                    color = readableSecondaryColor()
                )
            }
        }
        if (selected) {
            Icon(
                imageVector = Icons.Rounded.Check,
                contentDescription = null,
                tint = MaterialTheme.colorScheme.primary,
                modifier = Modifier.size(20.dp)
            )
        }
    }
}

@Composable
fun SettingsInfoRow(
    icon: ImageVector,
    tint: Color,
    title: String,
    subtitle: String,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(16.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(16.dp)
    ) {
        Box(
            modifier = Modifier
                .size(40.dp)
                .appGlassCard(CircleShape),
            contentAlignment = Alignment.Center
        ) {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = tint,
                modifier = Modifier.size(20.dp)
            )
        }
        Column(modifier = Modifier.weight(1f)) {
            SignatureText(
                text = title,
                style = MaterialTheme.typography.bodyLarge.copy(fontWeight = FontWeight.Medium),
                accentColor = tint,
                textColor = MaterialTheme.colorScheme.onSurface
            )
            Text(
                text = subtitle,
                style = MaterialTheme.typography.bodySmall,
                color = readableSecondaryColor(),
            )
        }
    }
}

@Composable
fun SettingsActionRow(
    icon: ImageVector,
    tint: Color,
    title: String,
    subtitle: String? = null,
    onClick: () -> Unit
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .semantics(mergeDescendants = true) { role = Role.Button }
            .smoothClickable { onClick() }
            .padding(16.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(16.dp)
    ) {
        Box(
            modifier = Modifier
                .size(40.dp)
                .appGlassCard(CircleShape),
            contentAlignment = Alignment.Center
        ) {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = tint,
                modifier = Modifier.size(20.dp)
            )
        }
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = title,
                style = MaterialTheme.typography.bodyLarge.copy(
                    fontWeight = FontWeight.Medium,
                    hyphens = Hyphens.Auto,
                ),
                color = MaterialTheme.colorScheme.onSurface,
            )
            if (subtitle != null) {
                Text(
                    text = subtitle,
                    style = MaterialTheme.typography.bodySmall.copy(hyphens = Hyphens.Auto),
                    color = readableSecondaryColor(),
                )
            }
        }
        Icon(
            imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowRight,
            contentDescription = null,
            tint = navigationInactiveColor(),
            modifier = Modifier.size(20.dp)
        )
    }
}

@Composable
fun SettingsSwitchRow(
    icon: ImageVector,
    tint: Color,
    title: String,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
    subtitle: String? = null,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .semantics(mergeDescendants = true) {
                role = Role.Switch
                toggleableState = if (checked) ToggleableState.On else ToggleableState.Off
            }
            .smoothClickable { onCheckedChange(!checked) }
            .padding(16.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(16.dp)
    ) {
        Box(
            modifier = Modifier
                .size(40.dp)
                .appGlassCard(CircleShape),
            contentAlignment = Alignment.Center
        ) {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = tint,
                modifier = Modifier.size(20.dp)
            )
        }
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = title,
                style = MaterialTheme.typography.bodyLarge.copy(
                    fontWeight = FontWeight.Medium,
                    hyphens = Hyphens.Auto,
                ),
                color = MaterialTheme.colorScheme.onSurface,
            )
            if (subtitle != null) {
                Text(
                    text = subtitle,
                    style = MaterialTheme.typography.bodySmall.copy(hyphens = Hyphens.Auto),
                    color = readableSecondaryColor(),
                )
            }
        }
        Switch(
            checked = checked,
            onCheckedChange = null,
            colors = SwitchDefaults.colors(
                checkedThumbColor = contrastColorOn(MaterialTheme.colorScheme.primary),
                checkedTrackColor = MaterialTheme.colorScheme.primary,
                uncheckedThumbColor = readableSecondaryColor(),
                uncheckedTrackColor = MaterialTheme.colorScheme.surfaceVariant,
                uncheckedBorderColor = MaterialTheme.colorScheme.outline,
            )
        )
    }
}

@Composable
fun ReminderTimeDialog(
    initialHour: Int,
    initialMinute: Int,
    onDismiss: () -> Unit,
    onConfirm: (Int, Int) -> Unit
) {
    var hour by remember { mutableIntStateOf(initialHour) }
    var minute by remember { mutableIntStateOf(initialMinute) }

    AppAlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.settings_reminder_time)) },
        confirmButton = {
            AppButton(
                onClick = { onConfirm(hour, minute) },
                containerColor = MaterialTheme.colorScheme.primary,
                contentColor = contrastColorOn(MaterialTheme.colorScheme.primary),
            ) {
                Text(stringResource(R.string.action_save))
            }
        },
        dismissButton = {
            AppTextButton(
                onClick = onDismiss,
                text = stringResource(R.string.action_cancel),
                contentColor = MaterialTheme.colorScheme.onSurface,
            )
        }
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(AppSpacing.sm, Alignment.CenterHorizontally),
            verticalAlignment = Alignment.CenterVertically
        ) {
            NumberPicker(
                value = hour,
                range = 0..23,
                onValueChange = { hour = it },
                label = stringResource(R.string.picker_hour),
            )
            // Align colon vertically with the numeric readout (offset slightly above the unit caption).
            Text(
                text = ":",
                style = MaterialTheme.typography.headlineMedium.copy(fontWeight = FontWeight.Bold),
                color = MaterialTheme.colorScheme.onSurface,
                modifier = Modifier.padding(bottom = 14.dp),
            )
            NumberPicker(
                value = minute,
                range = 0..59,
                onValueChange = { minute = it },
                label = stringResource(R.string.picker_minute),
            )
        }
    }
}

@Composable
private fun NumberPicker(
    value: Int,
    range: IntRange,
    onValueChange: (Int) -> Unit,
    label: String
) {
    Column(horizontalAlignment = Alignment.CenterHorizontally) {
        IconButton(onClick = { if (value < range.last) onValueChange(value + 1) }) {
            Icon(
                Icons.Rounded.Add,
                contentDescription = stringResource(R.string.picker_increase, label),
            )
        }
        Text(
            text = "%02d".format(value),
            style = MaterialTheme.typography.headlineMedium.copy(fontWeight = FontWeight.Bold)
        )
        Text(label, style = MaterialTheme.typography.labelSmall, color = readableSecondaryColor())
        IconButton(onClick = { if (value > range.first) onValueChange(value - 1) }) {
            Icon(
                Icons.Rounded.Remove,
                contentDescription = stringResource(R.string.picker_decrease, label),
            )
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun MonthlyBudgetSheet(
    currencyCode: String,
    currentBudget: Double?,
    onDismiss: () -> Unit,
    onSave: (Double?) -> Unit
) {
    // Prefill with the currency's decimal separator (e.g. "900,00" for EUR). The old
    // "%.2f".format(...) used the device locale, so on German devices the comma-formatted
    // prefill failed the digit/dot input filter and toDoubleOrNull(), silently clearing
    // the budget when Save was tapped without edits.
    var amountText by rememberSaveable {
        mutableStateOf(currentBudget?.let { CurrencyUtils.formatAmountForInput(it) } ?: "")
    }

    // Save only commits a valid positive amount; invalid or empty text can't silently
    // wipe the budget (use Clear for that). Parse follows the app language.
    val parsedBudget = CurrencyUtils.parseAmount(amountText)
    val canSave = parsedBudget != null && parsedBudget > 0.0 && parsedBudget < 1e9
    val sheetState = rememberFullSheetState()
    val focusManager = LocalFocusManager.current

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = appSheetContainerColor(),
        scrimColor = appSheetScrimColor(),
        contentWindowInsets = { appSheetWindowInsets() },
        dragHandle = { AppSheetDragHandle() },
        shape = AppSheetShape,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .sheetImeAndNavBarPadding()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = AppSpacing.base)
                .padding(bottom = AppSpacing.lg)
        ) {
            SheetHeader(
                title = stringResource(R.string.settings_budget_dialog_title),
                subtitle = stringResource(R.string.settings_budget_dialog_body),
            )

            Spacer(modifier = Modifier.height(AppSpacing.base))
            
            OutlinedTextField(
                value = amountText,
                onValueChange = { amountText = it },
                isError = amountText.isNotBlank() && !canSave,
                label = { Text(stringResource(R.string.settings_budget_amount_label, currencyCode)) },
                modifier = Modifier.fillMaxWidth(),
                keyboardOptions = KeyboardOptions(
                    keyboardType = KeyboardType.Decimal,
                    imeAction = ImeAction.Done,
                ),
                keyboardActions = KeyboardActions(
                    onDone = {
                        focusManager.clearFocus()
                        if (canSave) onSave(parsedBudget)
                    }
                ),
                singleLine = true,
                shape = RoundedCornerShape(AppRadius.interactive),
                colors = appTextFieldColors()
            )
            
            Spacer(modifier = Modifier.height(AppSpacing.lg))
            
            Row(horizontalArrangement = Arrangement.spacedBy(AppSpacing.sm)) {
                AppOutlinedButton(
                    onClick = { onSave(null) },
                    modifier = Modifier.weight(1f),
                    contentColor = financeExpenseTextColor()
                ) {
                    Text(stringResource(R.string.action_clear))
                }
                AppButton(
                    onClick = { parsedBudget?.let(onSave) },
                    enabled = canSave,
                    containerColor = MaterialTheme.colorScheme.primary,
                    contentColor = contrastColorOn(MaterialTheme.colorScheme.primary),
                    modifier = Modifier.weight(1f)
                ) {
                    Text(stringResource(R.string.action_save))
                }
            }
        }
    }
}
