package com.aus.ausgegeben

import android.Manifest
import android.os.Build
import android.os.Bundle
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.animation.*
import androidx.compose.animation.core.*
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.compose.ui.res.stringResource
import androidx.hilt.lifecycle.viewmodel.compose.hiltViewModel
import com.aus.ausgegeben.R
import com.aus.ausgegeben.data.*
import com.aus.ausgegeben.data.auth.AuthRepository
import com.aus.ausgegeben.notification.*
import com.aus.ausgegeben.ui.*
import com.aus.ausgegeben.ui.components.*
import com.aus.ausgegeben.ui.theme.*
import com.aus.ausgegeben.util.ConnectivityObserver
import com.aus.ausgegeben.util.ExportUtils
import com.google.accompanist.permissions.*
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import androidx.appcompat.app.AppCompatActivity
import kotlinx.coroutines.withContext
import com.aus.ausgegeben.util.localDayFlow
import com.aus.ausgegeben.util.runSuspendCatching
import com.aus.ausgegeben.util.startOfLocalDayMillis
import dagger.hilt.android.AndroidEntryPoint
import javax.inject.Inject

@AndroidEntryPoint
class MainActivity : AppCompatActivity() {
    @Inject lateinit var preferenceManager: PreferenceManager
    @Inject lateinit var authRepository: AuthRepository
    @Inject lateinit var preferencesCloudSync: PreferencesCloudSync
    @Inject lateinit var repository: AppRepository
    private var openAddFromNotificationState by mutableStateOf(false)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            setRecentsScreenshotEnabled(false)
        }
        consumeOpenAddIntent(intent)
        enableEdgeToEdge()
        setContent {
            val syncScope = rememberCoroutineScope()
            val currentUser by authRepository.authState.collectAsStateWithLifecycle()

            LaunchedEffect(currentUser?.uid) {
                val uid = currentUser?.uid
                if (uid == null) {
                    preferencesCloudSync.stop()
                } else {
                    preferencesCloudSync.start(uid, syncScope)
                }
            }
            DisposableEffect(preferencesCloudSync) {
                onDispose { preferencesCloudSync.stop() }
            }

            val themeMode by preferenceManager.themeModeFlow.collectAsStateWithLifecycle(initialValue = ThemeMode.SYSTEM)
            val highContrast by preferenceManager.highContrastFlow.collectAsStateWithLifecycle(initialValue = false)

            AusgegebenTheme(themeMode = themeMode, highContrast = highContrast) {
                MainApp(
                    repository = repository,
                    preferenceManager = preferenceManager,
                    authRepository = authRepository,
                    preferencesCloudSync = preferencesCloudSync,
                    openAddFromNotification = openAddFromNotificationState,
                    onOpenAddConsumed = { openAddFromNotificationState = false },
                )
            }
        }
    }

    override fun onNewIntent(intent: android.content.Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        consumeOpenAddIntent(intent)
    }

    private fun consumeOpenAddIntent(intent: android.content.Intent?) {
        if (intent?.getBooleanExtra(NotificationHelper.EXTRA_OPEN_ADD, false) == true) {
            openAddFromNotificationState = true
            intent.removeExtra(NotificationHelper.EXTRA_OPEN_ADD)
        }
    }
}

@OptIn(ExperimentalPermissionsApi::class)
@Composable
fun MainApp(
    repository: AppRepository,
    preferenceManager: PreferenceManager,
    authRepository: AuthRepository,
    preferencesCloudSync: PreferencesCloudSync,
    openAddFromNotification: Boolean = false,
    onOpenAddConsumed: () -> Unit = {},
) {
    val context = LocalContext.current
    val activity = LocalActivity.current as? AppCompatActivity ?: return
    val currentUser by authRepository.authState.collectAsStateWithLifecycle()
    val currency by preferenceManager.currencyFlow.collectAsStateWithLifecycle(initialValue = "EUR")
    val dailyReminder by preferenceManager.dailyReminderFlow.collectAsStateWithLifecycle(initialValue = true)
    val reminderHour by preferenceManager.reminderHourFlow.collectAsStateWithLifecycle(initialValue = 19)
    val reminderMinute by preferenceManager.reminderMinuteFlow.collectAsStateWithLifecycle(initialValue = 0)
    val onboardingComplete by preferenceManager.onboardingCompleteFlow.collectAsStateWithLifecycle(initialValue = false)
    val isOnline by remember(context) { ConnectivityObserver.observe(context) }.collectAsStateWithLifecycle(initialValue = true)
    val prefsSyncError by preferencesCloudSync.syncError.collectAsStateWithLifecycle(initialValue = null)
    val prefsSyncing by preferencesCloudSync.syncing.collectAsStateWithLifecycle(initialValue = false)
    val privacyMode by preferenceManager.privacyModeFlow.collectAsStateWithLifecycle(initialValue = false)
    val preferencesReady by preferencesCloudSync.preferencesReady.collectAsStateWithLifecycle(initialValue = false)
    val listenerError by repository.listenerError.collectAsStateWithLifecycle(initialValue = null)
    val snackbarHostState = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    var showAuthFromSettings by remember { mutableStateOf(false) }
    var verifyDismissed by remember { mutableStateOf(false) }
    var verifyBusy by remember { mutableStateOf(false) }
    var verifyInfo by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(currentUser?.uid) {
        verifyDismissed = false
        verifyInfo = null
    }
    val showVerifyBanner = currentUser != null && currentUser?.isEmailVerified == false && !verifyDismissed
    val verifyEmailSentMessage = stringResource(R.string.auth_verify_email_sent)
    val authErrorGenericMessage = stringResource(R.string.auth_error_generic)

    val notificationPermission = rememberPermissionState(
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            Manifest.permission.POST_NOTIFICATIONS
        } else {
            ""
        },
    )

    // ── ViewModels ──────────────────────────────────────────────
    val addViewModel: AddExpenseViewModel = hiltViewModel(activity)
    // Per-account ViewModels live in a store that is cleared when the account changes
    // (AUD-007), not in the Activity's store where each earlier account's stayed alive.
    val accountOwner = rememberAccountViewModelStoreOwner(activity, currentUser?.uid)
    val categoryViewModel: CategoryViewModel = hiltViewModel(accountOwner)
    val expenseViewModel: ExpenseViewModel = hiltViewModel(accountOwner)
    val insightsViewModel: InsightsViewModel = hiltViewModel(accountOwner)
    val authViewModel: AuthViewModel = hiltViewModel(activity)
    val recurringViewModel: RecurringViewModel = hiltViewModel(accountOwner)
    val recurringSnapshot by recurringViewModel.snapshot.collectAsStateWithLifecycle()
    // Keyed on the local day too (AUS-202): an app left open past midnight has new due
    // dates and no resume or reconnect to trigger catch-up for them.
    val recurringDay by remember { localDayFlow() }.collectAsStateWithLifecycle(initialValue = startOfLocalDayMillis())
    LaunchedEffect(currentUser?.uid, currentUser?.isEmailVerified, isOnline, recurringDay) { if(isOnline) recurringViewModel.synchronize() }

    val overlay = rememberAppOverlayState(addViewModel, expenseViewModel)

    // A restored draft survives only for the account that wrote it (F-06). Run the check
    // during composition, before the editor composes, so another account's amount/note can
    // never be painted for even one frame. The mismatch is then closed in an effect.
    val discardedForeignDraft = remember(currentUser?.uid) {
        addViewModel.bindOwner(currentUser?.uid)
    }
    LaunchedEffect(discardedForeignDraft) {
        if (discardedForeignDraft) overlay.closeOverlay()
    }

    // Reset overlays only when the account actually changes. This effect also runs on the
    // first composition; unconditionally closing would destroy an editor restored after
    // rotation/process death before the user sees it.
    var previousOwnerUid by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(currentUser?.uid) {
        val uid = currentUser?.uid
        if (previousOwnerUid != null && previousOwnerUid != uid) {
            overlay.closeOverlay()
        }
        previousOwnerUid = uid
    }

    // Keyed on the time too, so a reminder-time change synced from another device
    // (which doesn't toggle dailyReminder) still reschedules the local WorkManager job.
    LaunchedEffect(currentUser?.uid, dailyReminder, reminderHour, reminderMinute) {
        NotificationHelper.ensureChannel(context)
        if (currentUser != null && dailyReminder) {
            ReminderScheduler.scheduleNext(context, reminderHour, reminderMinute)
        } else {
            ReminderScheduler.cancel(context)
            NotificationHelper.cancelReminder(context)
        }
    }

    // Onboarding and the settings toggle both request POST_NOTIFICATIONS when the
    // user turns reminders on, but the pref can also arrive from another device via
    // PreferencesCloudSync, which routes through neither. That left the worker
    // running on schedule while every notification it posted was silently dropped.
    //
    // Gated on onboardingComplete because dailyReminderFlow defaults to true, so
    // without it a fresh install would prompt here before onboarding got the chance.
    var reminderPermissionRequested by remember { mutableStateOf(false) }
    LaunchedEffect(onboardingComplete, dailyReminder, notificationPermission.status) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            onboardingComplete &&
            dailyReminder &&
            !notificationPermission.status.isGranted &&
            !reminderPermissionRequested
        ) {
            // Once per process: a permanently denied permission shows no dialog, and
            // re-launching on every recomposition would be pointless noise.
            reminderPermissionRequested = true
            notificationPermission.launchPermissionRequest()
        }
    }

    val deletedMessage = stringResource(R.string.snackbar_transaction_deleted)
    val undoLabel = stringResource(R.string.snackbar_undo)
    val duplicatedMessage = stringResource(R.string.snackbar_transaction_duplicated)
    val savedMessage = stringResource(R.string.snackbar_transaction_saved)
    val updatedMessage = stringResource(R.string.snackbar_transaction_updated)
    val deleteFailedMessage = stringResource(R.string.snackbar_transaction_delete_failed)
    val duplicateFailedMessage = stringResource(R.string.snackbar_transaction_duplicate_failed)
    val verifyRequiredMessage = stringResource(R.string.auth_verify_required)
    val notFoundMessage = stringResource(R.string.snackbar_transaction_not_found)
    val queuedWriteFailedMessage = stringResource(R.string.snackbar_queued_write_failed)
    fun showSnackbar(message: String) {
        scope.launch { snackbarHostState.showSnackbar(message) }
    }
    LaunchedEffect(repository) {
        repository.queuedWriteFailed.collect {
            showSnackbar(queuedWriteFailedMessage)
        }
    }
    fun failureMessage(fallback: String, error: String?): String =
        if (error == "EMAIL_NOT_VERIFIED") verifyRequiredMessage else fallback


    // Seed once signed-in prefs (incl. locale) are ready — only after email verification
    // so Firestore category writes match security rules.
    LaunchedEffect(currentUser?.uid, currentUser?.isEmailVerified, preferencesReady) {
        if (currentUser == null || !preferencesReady || currentUser?.isEmailVerified != true) {
            return@LaunchedEffect
        }
        withContext(Dispatchers.IO) {
            runSuspendCatching { repository.ensureSeeded() }
        }
    }

    // On its own, not in ensureSeeded: it waits for a connection, however long that takes.
    LaunchedEffect(currentUser?.uid, isOnline) {
        if (currentUser != null) runSuspendCatching { repository.findRefusedExpenses() }
    }

    LaunchedEffect(openAddFromNotification, onboardingComplete, currentUser?.uid) {
        if (openAddFromNotification && onboardingComplete && currentUser != null) {
            overlay.openAddFlow()
            onOpenAddConsumed()
        }
    }

    if (!onboardingComplete) {
        OnboardingScreen(
            onComplete = {
                scope.launch { preferenceManager.setOnboardingComplete() }
            },
            onEnableReminders = {
                scope.launch {
                    preferenceManager.updateDailyReminder(true)
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                        !notificationPermission.status.isGranted
                    ) {
                        notificationPermission.launchPermissionRequest()
                    }
                    ReminderScheduler.scheduleNext(context, reminderHour, reminderMinute)
                }
            }
        )
        return
    }

    // Sign-in is mandatory (matches web): the Firestore-backed repository has no
    // local fallback, so an unauthenticated session could neither load nor save data.
    if (currentUser == null || showAuthFromSettings) {
        AuthScreen(
            viewModel = authViewModel,
            onAuthenticated = { showAuthFromSettings = false },
            onDismiss = if (currentUser != null) {
                { showAuthFromSettings = false }
            } else {
                null
            },
        )
        return
    }

    val lifecycleOwner = LocalLifecycleOwner.current
    DisposableEffect(lifecycleOwner, recurringViewModel) {
        val observer=androidx.lifecycle.LifecycleEventObserver { _, event -> if(event==androidx.lifecycle.Lifecycle.Event.ON_RESUME) recurringViewModel.synchronize() }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    AppScreen {
        val primary = MaterialTheme.colorScheme.primary
        val isWide = isWideScreen()
        val showRail = overlay.showBottomNav && isWide
        val systemBarInsets = WindowInsets.systemBars.union(WindowInsets.displayCutout)
        val selectTab: (Route) -> Unit = { route ->
            if (overlay.selectedTab != route) {
                overlay.selectedTab = route
            }
        }
        Scaffold(
            containerColor = Color.Transparent,
            contentColor = MaterialTheme.colorScheme.onBackground,
            contentWindowInsets = WindowInsets(0, 0, 0, 0),
            snackbarHost = {
                SnackbarHost(
                    hostState = snackbarHostState,
                    modifier = if (showRail || !overlay.showBottomNav) {
                        Modifier.windowInsetsPadding(
                            systemBarInsets.only(WindowInsetsSides.Horizontal + WindowInsetsSides.Bottom),
                        )
                    } else {
                        Modifier
                    },
                ) { data ->
                    AppSnackbar(
                        snackbarData = data,
                        actionColor = primary,
                    )
                }
            },
            floatingActionButton = {
                AnimatedVisibility(
                    visible = overlay.showBottomNav && overlay.selectedTab == Route.ExpenseList && !isWide,
                    enter = scaleIn(initialScale = 0.86f) + fadeIn(),
                    exit = scaleOut(targetScale = 0.86f) + fadeOut(),
                ) {
                    AppFab(
                        onClick = { overlay.openAddFlow() },
                        icon = Icons.Rounded.Add,
                        contentDescription = stringResource(R.string.nav_add_transaction),
                        containerColor = financeIncomeColor(),
                    )
                }
            },
            bottomBar = {
                // At 600dp and wider the tabs move to the side rail below.
                if (overlay.showBottomNav && !isWide) {
                    MainBottomNavigation(
                        currentRoute = overlay.selectedTab,
                        onNavigate = selectTab,
                    )
                }
            }
        ) { innerPadding ->
            val layoutDirection = LocalLayoutDirection.current
            Row(modifier = Modifier.fillMaxSize()) {
                if (showRail) {
                    MainNavigationRail(
                        currentRoute = overlay.selectedTab,
                        onNavigate = selectTab,
                        onAddTransaction = overlay::openAddFlow,
                    )
                }
                Column(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxHeight()
                        .then(
                            if (showRail) {
                                Modifier.windowInsetsPadding(
                                    systemBarInsets.only(WindowInsetsSides.End + WindowInsetsSides.Vertical),
                                )
                            } else {
                                Modifier.statusBarsPadding()
                            },
                        )
                        .padding(
                            start = innerPadding.calculateStartPadding(layoutDirection),
                            end = innerPadding.calculateEndPadding(layoutDirection),
                            bottom = innerPadding.calculateBottomPadding()
                        )
                        .consumeWindowInsets(innerPadding)
                ) {
                    // Offline / cloud-sync-error banner — same SyncErrorBanner used in Settings,
                    // so there's one visual treatment for "something's wrong with sync" everywhere.
                    AnimatedVisibility(visible = !isOnline) {
                        SyncErrorBanner(
                            error = stringResource(R.string.settings_sync_error_network),
                            onRetry = { preferencesCloudSync.retry() },
                            modifier = Modifier.padding(horizontal = AppSpacing.md, vertical = AppSpacing.sm),
                        )
                    }
                    AnimatedVisibility(visible = isOnline && showVerifyBanner) {
                        EmailVerifyBanner(
                            infoMessage = verifyInfo,
                            busy = verifyBusy,
                            onResend = {
                                scope.launch {
                                    verifyBusy = true
                                    verifyInfo = null
                                    authRepository.sendEmailVerification()
                                        .onSuccess { verifyInfo = verifyEmailSentMessage }
                                        .onFailure { verifyInfo = authErrorGenericMessage }
                                    verifyBusy = false
                                }
                            },
                            onRefresh = {
                                scope.launch {
                                    verifyBusy = true
                                    verifyInfo = null
                                    authRepository.reloadCurrentUser()
                                        .onFailure { verifyInfo = authErrorGenericMessage }
                                    verifyBusy = false
                                }
                            },
                            onDismiss = { verifyDismissed = true },
                            modifier = Modifier.padding(horizontal = AppSpacing.md, vertical = AppSpacing.sm),
                        )
                    }
                    // Saved offline and then refused by the server: totals on every tab are off.
                    val refusedExpenses by remember(currentUser?.uid) {
                        currentUser?.uid?.let(preferenceManager::refusedExpenses) ?: flowOf(emptyList())
                    }.collectAsStateWithLifecycle(initialValue = emptyList())
                    UnsavedExpensesBanner(
                        refusedExpenses,
                        currencyCode = currency,
                        privacyMode = privacyMode,
                        onRetry = { operation ->
                            val change = operation.change
                            val owner = currentUser?.uid
                            val content = operation.content
                            when {
                                change == null -> overlay.openRetryFlow(operation, owner)
                                owner == null || content == null -> Unit
                                change.deleted -> scope.launch {
                                    repository.deleteRecordExpense(content, owner)
                                        .mapCatching { preferenceManager.completeExpenseSubmission(operation.operationId) }
                                        .onFailure { showSnackbar(failureMessage(deleteFailedMessage, it.message)) }
                                }
                                else -> scope.launch {
                                    val stored = runSuspendCatching { repository.storedExpense(change.documentId) }.getOrNull()
                                    if (stored == null) showSnackbar(notFoundMessage)
                                    else overlay.openRetryFlow(operation, owner, stored)
                                }
                            }
                        },
                        onDiscard = { operation ->
                            scope.launch {
                                runSuspendCatching { preferenceManager.completeExpenseSubmission(operation.operationId) }
                                    .onFailure { showSnackbar(authErrorGenericMessage) }
                            }
                        },
                        modifier = Modifier.padding(horizontal = AppSpacing.md, vertical = AppSpacing.sm),
                    )
                    // Quarantined recurring templates mean totals may be missing scheduled
                    // transactions, so the warning belongs on every tab, not only in Settings.
                    val recurringIssues by recurringViewModel.issueState.collectAsStateWithLifecycle()
                    var reviewingRecurring by remember(currentUser?.uid) { mutableStateOf(false) }
                    com.aus.ausgegeben.ui.components.RecurringIssuesBanner(
                        recurringIssues,
                        modifier = Modifier.padding(horizontal = AppSpacing.md, vertical = AppSpacing.sm),
                        onReview = { reviewingRecurring = true },
                    )
                    val resources = LocalResources.current
                    val backupOwner = currentUser?.takeIf { it.isEmailVerified }
                    val backupReminder by remember(backupOwner?.uid) {
                        backupOwner?.uid?.let(preferenceManager::backupReminder) ?: flowOf(null)
                    }.collectAsStateWithLifecycle(initialValue = null)
                    var backupBusy by remember(backupOwner?.uid) { mutableStateOf(false) }
                    // recurringDay: an app left open for days notices when the month is over.
                    val backupDue = remember(backupReminder, backupOwner?.createdAt, recurringDay) {
                        backupReminder?.let { isBackupDue(it, backupOwner?.createdAt, System.currentTimeMillis()) } == true
                    }
                    // Offline there is nothing to offer: an export reads the account from the server.
                    if (backupOwner != null && backupDue && isOnline) {
                        BackupReminderBanner(
                            exportedAt = backupReminder?.exportedAt,
                            busy = backupBusy,
                            onExport = {
                                scope.launch {
                                    backupBusy = true
                                    val result = ExportUtils.exportBackupJson(context, repository, preferenceManager)
                                    backupBusy = false
                                    showSnackbar(resources.getString(result.backupMessage))
                                }
                            },
                            onLater = { scope.launch { preferenceManager.snoozeBackupReminder(backupOwner.uid) } },
                            modifier = Modifier.padding(horizontal = AppSpacing.md, vertical = AppSpacing.sm),
                        )
                    }
                    if (reviewingRecurring) {
                        val reviewCategories by repository.allCategories.collectAsStateWithLifecycle(initialValue = emptyList())
                        com.aus.ausgegeben.ui.RecurringManagerSheet(
                            isOpen = true,
                            onDismissRequest = { reviewingRecurring = false },
                            vm = recurringViewModel,
                            categories = reviewCategories,
                            owner = currentUser?.uid,
                            canWrite = currentUser?.isEmailVerified == true,
                            currencyCode = currency,
                        )
                    }
                    Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
                        MainTabPager(
                            currentRoute = overlay.selectedTab,
                            onRouteChange = selectTab,
                            recordContent = {
                                androidx.compose.runtime.key(currentUser?.uid) {
                                    RecordScreen(
                                        viewModel = expenseViewModel,
                                        currencyCode = currency,
                                        privacyMode = privacyMode,
                                        onTogglePrivacyMode = {
                                            scope.launch { preferenceManager.updatePrivacyMode(!privacyMode) }
                                        },
                                        dataError = listenerError,
                                        onRetryDataError = { repository.retryListeners() },
                                        onAddTransaction = overlay::openAddFlow,
                                        // Only the signed-in account's templates, never a previous account's.
                                        recurringTemplates = recurringSnapshot.rows.takeIf {
                                            recurringSnapshot.owner != null && recurringSnapshot.owner == currentUser?.uid
                                        } ?: emptyList(),
                                        onExpenseClick = { expense -> overlay.openEditFlow(expense, currentUser?.uid) },
                                        onExpenseDeleted = { expense ->
                                            scope.launch {
                                                val result = snackbarHostState.showSnackbar(
                                                    message = deletedMessage,
                                                    actionLabel = undoLabel,
                                                    // Long (about 10 s) leaves slower users time to undo.
                                                    duration = SnackbarDuration.Long
                                                )
                                                if (result == SnackbarResult.ActionPerformed) {
                                                    expenseViewModel.undoSoftDelete(expense)
                                                } else {
                                                    expenseViewModel.commitSoftDelete(expense) { success, error ->
                                                        if (!success) {
                                                            showSnackbar(failureMessage(deleteFailedMessage, error))
                                                        }
                                                    }
                                                }
                                            }
                                        },
                                        onExpenseDeleteFailed = { error ->
                                            showSnackbar(failureMessage(deleteFailedMessage, error))
                                        },
                                        onExpenseDuplicated = {
                                            showSnackbar(duplicatedMessage)
                                        },
                                        onExpenseDuplicateFailed = { error ->
                                            showSnackbar(failureMessage(duplicateFailedMessage, error))
                                        }
                                    )
                                }
                            },
                            billsContent = {
                                key(currentUser?.uid) {
                                    BillsScreen(
                                        viewModel = insightsViewModel,
                                        currencyCode = currency,
                                        privacyMode = privacyMode,
                                        onTogglePrivacyMode = {
                                            scope.launch { preferenceManager.updatePrivacyMode(!privacyMode) }
                                        },
                                        dataError = listenerError,
                                        onRetryDataError = { repository.retryListeners() },
                                        onAddTransaction = overlay::openAddFlow,
                                        onManageBudgets = { overlay.selectedTab = Route.Settings },
                                        onDrillDownCategory = { categoryId, periodKey, typeFilter ->
                                            val targetPeriod = when {
                                                periodKey == "all_time" || periodKey == "this_month" || periodKey.startsWith("month:") -> periodKey
                                                else -> com.aus.ausgegeben.util.RecordListPeriod.THIS_MONTH.key
                                            }
                                            val resolvedType = when (typeFilter) {
                                                "expense" -> TransactionTypeFilter.EXPENSE
                                                "income" -> TransactionTypeFilter.INCOME
                                                "transfer" -> TransactionTypeFilter.TRANSFER
                                                else -> TransactionTypeFilter.ALL
                                            }
                                            expenseViewModel.setListPeriod(targetPeriod)
                                            expenseViewModel.setSearchQuery("")
                                            expenseViewModel.setMinAmount("")
                                            expenseViewModel.setMaxAmount("")
                                            expenseViewModel.setTypeFilter(resolvedType)
                                            expenseViewModel.setCategoryFilter(categoryId)
                                            overlay.selectedTab = Route.ExpenseList
                                        },
                                    )
                                }
                            },
                            settingsContent = {
                                SettingsScreen(
                                    recurringViewModel = recurringViewModel,
                                    repository = repository,
                                    preferenceManager = preferenceManager,
                                    authRepository = authRepository,
                                    authViewModel = authViewModel,
                                    syncing = prefsSyncing,
                                    syncError = prefsSyncError,
                                    onRetrySync = { preferencesCloudSync.retry() },
                                    onNavigateToCategories = {
                                        overlay.overlayStack.clear()
                                        overlay.overlayStack.add(Route.CategoryList)
                                    },
                                    onShowMessage = ::showSnackbar,
                                    onRequestNotificationPermission = {
                                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                                            !notificationPermission.status.isGranted
                                        ) {
                                            notificationPermission.launchPermissionRequest()
                                        }
                                    },
                                    onRequestSignIn = { showAuthFromSettings = true },
                                )
                            }
                        )

                        MainOverlayHost(
                            visible = overlay.currentOverlay != null,
                            content = {
                                if (overlay.overlayStack.contains(Route.AddTransaction)) {
                                    AddTransactionScreen(
                                        viewModel = addViewModel,
                                        categoryViewModel = categoryViewModel,
                                        currencyCode = currency,
                                        currentUid = currentUser?.uid,
                                        onTransactionSaved = { wasEditing ->
                                            overlay.closeOverlay()
                                            showSnackbar(if (wasEditing) updatedMessage else savedMessage)
                                        },
                                        onBack = {
                                            addViewModel.resetForm()
                                            overlay.closeOverlay()
                                        },
                                        onValidationError = { message -> showSnackbar(message) },
                                        onBudgetAlert = { message -> showSnackbar(message) }
                                    )
                                }

                                if (overlay.currentOverlay == Route.CategoryList) {
                                    CategoryScreen(
                                        viewModel = categoryViewModel,
                                        onBack = overlay::closeOverlay,
                                        onShowMessage = ::showSnackbar
                                    )
                                }
                            },
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun MainOverlayHost(
    visible: Boolean,
    content: @Composable () -> Unit,
) {
    AnimatedVisibility(
        visible = visible,
        enter = slideInVertically(initialOffsetY = { it / 2 }, animationSpec = tween(400, easing = EaseOutQuart)) + fadeIn(animationSpec = tween(300)),
        exit = slideOutVertically(targetOffsetY = { it / 2 }, animationSpec = tween(350, easing = EaseInQuart)) + fadeOut(animationSpec = tween(250)),
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(MaterialTheme.colorScheme.background),
            content = { content() },
        )
    }
}
