package com.aus.ausgegeben.ui

import android.text.InputType
import android.util.TypedValue
import android.view.Gravity
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.EditText
import androidx.activity.compose.BackHandler
import androidx.compose.animation.*
import androidx.compose.animation.core.*
import androidx.compose.foundation.*
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.Backspace
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.hideFromAccessibility
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.Hyphens
import androidx.compose.ui.text.style.LineBreak
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.res.ResourcesCompat
import androidx.core.widget.doAfterTextChanged
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.aus.ausgegeben.R
import com.aus.ausgegeben.data.entity.Category
import com.aus.ausgegeben.ui.components.*
import com.aus.ausgegeben.ui.theme.*
import com.aus.ausgegeben.util.*
import kotlinx.coroutines.launch

private object ObsidianTokens {
    @Composable
    fun background() = MaterialTheme.colorScheme.background

    @Composable
    fun surface() = appGlassBase()

    @Composable
    fun slate() = readableSecondaryColor()

    @Composable
    fun voidContent() = navigationInactiveColor()

    @Composable
    fun hairline() = appDividerColor()

    @Composable
    fun income() = financeIncomeColor()

    @Composable
    fun incomeText() = financeIncomeTextColor()

    @Composable
    fun expense() = financeExpenseColor()

    @Composable
    fun expenseText() = financeExpenseTextColor()

    @Composable
    fun transfer() = financeTransferColor()

    @Composable
    fun labelStyle() = sectionLabelStyle()

    val TabularValueStyle = TextStyle(
        fontFeatureSettings = "tnum",
        fontWeight = FontWeight.SemiBold
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AddTransactionScreen(
    viewModel: AddExpenseViewModel,
    categoryViewModel: CategoryViewModel,
    currencyCode: String = "EUR",
    currentUid: String? = null,
    onTransactionSaved: (wasEditing: Boolean) -> Unit,
    onBack: () -> Unit,
    onValidationError: (String) -> Unit,
    onBudgetAlert: ((String) -> Unit)? = null,
    modifier: Modifier = Modifier
) {
    val transactionType by viewModel.draftType.collectAsStateWithLifecycle()
    val selectedTab = TransactionType.entries.indexOf(transactionType).coerceAtLeast(0)
    val amountText by viewModel.amount.collectAsStateWithLifecycle()
    val remarkText by viewModel.note.collectAsStateWithLifecycle()

    var showManageSheet by remember { mutableStateOf(false) }
    var showEditorDialog by remember { mutableStateOf(false) }
    var showDatePicker by remember { mutableStateOf(false) }
    var showDiscardConfirm by remember { mutableStateOf(false) }

    var editingCategory by remember { mutableStateOf<Category?>(null) }
    var categoryToDelete by remember { mutableStateOf<Category?>(null) }

    val categories by viewModel.categories.collectAsStateWithLifecycle()
    val selectedCategory by viewModel.selectedCategory.collectAsStateWithLifecycle()
    val editingExpenseId by viewModel.editingExpenseId.collectAsStateWithLifecycle()
    val dateMillis by viewModel.dateMillis.collectAsStateWithLifecycle()
    val isSaving by viewModel.isSaving.collectAsStateWithLifecycle()
    val isDraftLoading by viewModel.isDraftLoading.collectAsStateWithLifecycle()
    val isReorderingCategories by categoryViewModel.isReordering.collectAsStateWithLifecycle()

    val isEditing = editingExpenseId != null
    val scope = rememberCoroutineScope()
    val haptics = rememberAppHaptics()

    val typeAccent by animateColorAsState(
        targetValue = when (transactionType) {
            TransactionType.INCOME -> ObsidianTokens.income()
            TransactionType.TRANSFER -> ObsidianTokens.transfer()
            else -> ObsidianTokens.expense()
        },
        label = "typeAccent"
    )

    // Ink variant of the same accent: the icon tints and the amount read as text,
    // so they must clear AA on light surfaces where the coral fill does not.
    val typeAccentText by animateColorAsState(
        targetValue = when (transactionType) {
            TransactionType.INCOME -> ObsidianTokens.incomeText()
            TransactionType.TRANSFER -> ObsidianTokens.transfer()
            else -> ObsidianTokens.expenseText()
        },
        label = "typeAccentText"
    )

    val filteredCategories = remember(transactionType, categories) {
        categories.filter {
            it.id != "0" && it.name.isNotBlank() && CategoryGroups.matches(transactionType, it)
        }
    }
    var showCategorySearch by remember(transactionType) { mutableStateOf(false) }

    val hasAmount = (CurrencyUtils.parseAmount(amountText) ?: 0.0) > 0
    val hasCategory = selectedCategory != null
    val canSave = hasCategory && hasAmount
    val hasCategories = categories.isNotEmpty()
    // Compared against the values this form opened with, so an edited transaction is
    // only "dirty" once the user actually changes something. Both the system back
    // gesture and the close button go through `requestClose`.
    //
    // Every input is read *inside* the lambda on purpose. `isDraftLoading` and the
    // transaction type are view-model values; capturing them during composition is the
    // same staleness class that made an earlier version of this guard miss edits
    // entirely (the composition that produced the lambda does not re-run for a keystroke
    // that only updates the view model). Reading `draftType` and the loading flag at
    // click time keeps the decision current.
    fun typeNow(): TransactionType = viewModel.draftType.value

    val requestClose: () -> Unit = close@{
        if (viewModel.isSaving.value) return@close
        if (
            discardPromptRequired(viewModel.isDraftLoading.value) {
                viewModel.hasUnsavedChanges(typeNow())
            }
        ) {
            haptics.light()
            showDiscardConfirm = true
        } else {
            onBack()
        }
    }

    BackHandler { requestClose() }

    if (showDiscardConfirm) {
        AppDestructiveConfirmDialog(
            onDismissRequest = { showDiscardConfirm = false },
            title = { Text(stringResource(R.string.add_unsaved_changes_title)) },
            text = { AppDialogBodyText(stringResource(R.string.add_unsaved_changes_body)) },
            confirmLabel = stringResource(R.string.add_discard),
            dismissLabel = stringResource(R.string.action_cancel),
            onConfirm = {
                showDiscardConfirm = false
                onBack()
            },
        )
    }

    AppScreen(aurora = true) {
        if (isDraftLoading) {
            Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                CircularProgressIndicator(color = MaterialTheme.colorScheme.primary)
            }
        } else {
            val isWide = isWideScreen()
            Box(
                modifier = Modifier.fillMaxSize(),
                contentAlignment = Alignment.TopCenter
            ) {
                Scaffold(
                    modifier = if (isWide) Modifier.widthIn(max = 640.dp).fillMaxWidth() else Modifier.fillMaxSize(),
                    containerColor = Color.Transparent,
                    contentColor = MaterialTheme.colorScheme.onBackground,
                    contentWindowInsets = WindowInsets(0, 0, 0, 0),
                    topBar = {
                        ObsidianTopBar(
                            isEditing = isEditing,
                            onBack = requestClose,
                            accentColor = typeAccent
                        )
                    }
                ) { innerPadding ->
                    val density = LocalDensity.current
                    val isImeVisible = WindowInsets.ime.getBottom(density) > 0
                    val formScrollState = rememberScrollState()

                    BoxWithConstraints(
                        modifier = Modifier
                            .fillMaxSize()
                            .padding(innerPadding)
                            .then(if (isImeVisible) Modifier.imePadding() else Modifier),
                    ) {
                        // Track the stable non-IME viewport height so opening the soft keyboard
                        // never tears down and rebuilds the scroll container mid-animation.
                        var stableHeight by remember { mutableStateOf(maxHeight) }
                        if (!isImeVisible) {
                            stableHeight = maxHeight
                        }
                        val scrollTogether = !isImeVisible && (stableHeight < 600.dp || density.fontScale > 1.3f)

                        Column(
                            modifier = if (scrollTogether) {
                                Modifier
                                    .fillMaxWidth()
                                    .verticalScroll(formScrollState)
                                    .heightIn(min = maxHeight)
                            } else {
                                Modifier.fillMaxSize()
                            },
                            verticalArrangement = Arrangement.SpaceBetween,
                        ) {
                        Column(
                            modifier = if (scrollTogether) {
                                Modifier.fillMaxWidth()
                            } else {
                                Modifier
                                    .weight(1f)
                                    .fillMaxWidth()
                                    .verticalScroll(formScrollState)
                            }
                        ) {
                            IosSegmentedControl(
                                options = listOf(
                                    stringResource(R.string.add_type_expense),
                                    stringResource(R.string.add_type_income),
                                    stringResource(R.string.add_type_transfer),
                                ),
                                selectedIndex = selectedTab,
                                onSelected = { index ->
                                    // The view model owns the type so a restored draft keeps
                                    // the tab the user was on.
                                    val newType = when (index) {
                                        1 -> TransactionType.INCOME
                                        2 -> TransactionType.TRANSFER
                                        else -> TransactionType.EXPENSE
                                    }
                                    viewModel.setDraftType(newType)
                                    // A category of the old type can't be saved under the new
                                    // type — swap to the new type's first category (like web)
                                    // instead of leaving a doomed selection behind.
                                    val current = viewModel.selectedCategory.value
                                    if (current != null && !CategoryGroups.matches(newType, current)) {
                                        val replacement = categories.firstOrNull {
                                            it.id != "0" && it.name.isNotBlank() && CategoryGroups.matches(newType, it)
                                        }
                                        if (replacement != null) {
                                            viewModel.onCategorySelect(replacement)
                                        } else {
                                            viewModel.clearCategorySelection()
                                        }
                                    }
                                },
                                modifier = Modifier.padding(horizontal = AppSpacing.md),
                                accent = typeAccent,
                            )

                            Spacer(modifier = Modifier.height(AppSpacing.sm))

                            if (!hasCategories) {
                                Box(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(AppSpacing.lg),
                                    contentAlignment = Alignment.Center
                                ) {
                                    EmptyStateMessage(
                                        icon = Icons.Rounded.Category,
                                        title = stringResource(R.string.add_no_categories_title),
                                        subtitle = stringResource(R.string.add_no_categories_subtitle),
                                        actionLabel = stringResource(R.string.add_create_category),
                                        onAction = { showEditorDialog = true },
                                    )
                                }
                            } else {
                                // Category first: it is the one field every entry needs, while
                                // date and note usually keep their defaults. Below them, a phone
                                // with an enlarged display size (e.g. 460 dpi on a Pixel 7) left
                                // only ~300 dp above the keypad and the category row scrolled out
                                // of view, so every entry needed a scroll before a category tap.
                                ObsidianCategoryHeader(
                                    onManage = { showManageSheet = true },
                                    onSearch = if (filteredCategories.size >= 8) {
                                        { showCategorySearch = true }
                                    } else null,
                                    highlight = hasAmount && !hasCategory && !isSaving,
                                )

                                ObsidianCategorySlider(
                                    categories = filteredCategories,
                                    selectedCategory = selectedCategory,
                                    onCategorySelected = { viewModel.onCategorySelect(it) },
                                    onAddCategory = {
                                        editingCategory = null
                                        showEditorDialog = true
                                    }
                                )

                                Spacer(modifier = Modifier.height(AppSpacing.sm))

                                ObsidianFieldGroup {
                                    DatePickerRow(
                                        dateMillis = dateMillis,
                                        accentColor = typeAccentText,
                                        onClick = { showDatePicker = true }
                                    )

                                    HorizontalDivider(color = ObsidianTokens.hairline(), thickness = 0.5.dp)

                                    ObsidianNoteField(
                                        remark = remarkText,
                                        onRemarkChange = { viewModel.onNoteChange(it) },
                                        accentColor = typeAccentText,
                                    )
                                }

                                Spacer(modifier = Modifier.height(AppSpacing.sm))
                            }
                        }

                        // Hide the custom numeric keypad smoothly while the system soft keyboard
                        // is open for Note entry, so the two keyboards never fight for viewport space.
                        AnimatedVisibility(
                            visible = !isImeVisible,
                            enter = expandVertically(expandFrom = Alignment.Bottom, animationSpec = tween(180)) + fadeIn(tween(140)),
                            exit = shrinkVertically(shrinkTowards = Alignment.Bottom, animationSpec = tween(150)) + fadeOut(tween(110)),
                        ) {
                            ObsidianNumpadContainer(
                                amountText = amountText,
                                currencyCode = currencyCode,
                                transactionType = transactionType,
                                canSave = canSave && !isSaving,
                                hasAmount = hasAmount,
                                hasCategory = hasCategory,
                                isEditing = isEditing,
                                onKeyPress = { key ->
                                    viewModel.onAmountChange(NumericKeypadHelper.handleKeyInput(amountText, key, CurrencyUtils.decimalSeparator()))
                                },
                                onBackspace = {
                                    viewModel.onAmountChange(NumericKeypadHelper.handleBackspace(amountText))
                                },
                                onClear = { viewModel.onAmountChange("0") },
                                onSave = {
                                    viewModel.saveExpense(
                                        type = transactionType,
                                        onSuccess = {
                                            haptics.success()
                                            onTransactionSaved(isEditing)
                                        },
                                        onError = {
                                            haptics.medium()
                                            onValidationError(it)
                                        },
                                        onBudgetAlert = onBudgetAlert,
                                        currentUid = currentUid
                                    )
                                },
                            )
                        }
                    }
                    }
                }
            }
        }
    }

    if (showCategorySearch) {
        TransactionCategorySearch(
            categories = filteredCategories,
            onDismiss = { showCategorySearch = false },
            onSelect = {
                viewModel.onCategorySelect(it)
                showCategorySearch = false
            },
        )
    }

    if (showManageSheet) {
        CategoryManageSheet(
            categories = categories,
            transactionType = transactionType,
            onDismiss = { showManageSheet = false },
            onAddCategory = {
                editingCategory = null
                showEditorDialog = true
            },
            onEditCategory = { category ->
                editingCategory = category
                showEditorDialog = true
            },
            onDeleteCategory = { categoryToDelete = it },
            onMoveCategory = categoryViewModel::moveCategory,
            isReordering = isReorderingCategories,
            onDeduplicate = {
                categoryViewModel.deduplicateCategories()
            }
        )
    }

    if (showEditorDialog) {
        CategoryEditorDialog(
            initialCategory = editingCategory,
            lockTransactionType = if (editingCategory == null) transactionType else null,
            onDismiss = {
                showEditorDialog = false
                editingCategory = null
            },
            onConfirm = { name, type, colorInt, iconName ->
                if (editingCategory != null) {
                    categoryViewModel.updateCategory(
                        editingCategory!!.copy(name = name, transactionType = type, colorInt = colorInt, iconName = iconName)
                    )
                } else {
                    categoryViewModel.addCategory(
                        name = name, iconName = iconName, colorInt = colorInt, transactionType = type,
                        onAdded = { viewModel.onCategorySelect(it) }
                    )
                }
                showEditorDialog = false
                editingCategory = null
            }
        )
    }

    categoryToDelete?.let { category ->
        AppDestructiveConfirmDialog(
            onDismissRequest = { categoryToDelete = null },
            title = { Text(stringResource(R.string.add_delete_category_title)) },
            text = {
                AppDialogBodyText(
                    stringResource(
                        R.string.add_delete_category_body,
                        category.name,
                        stringResource(R.string.add_delete_category_fallback),
                    ),
                )
            },
            confirmLabel = stringResource(R.string.action_delete),
            onConfirm = {
                if (selectedCategory?.id == category.id) viewModel.clearCategorySelection()
                categoryViewModel.deleteCategory(category)
                categoryToDelete = null
            },
        )
    }

    if (showDatePicker) {
        AppDatePickerSheet(
            initialSelectedDateMillis = dateMillis,
            title = stringResource(R.string.add_date_label),
            onDismiss = { showDatePicker = false },
            onConfirm = {
                viewModel.onDateChange(it)
                showDatePicker = false
            }
        )
    }
}

@Composable
private fun ObsidianTopBar(
    isEditing: Boolean,
    onBack: () -> Unit,
    accentColor: Color
) {
    val contentColor = MaterialTheme.colorScheme.onSurface

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = AppSpacing.md, vertical = AppSpacing.xs),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Box(
            modifier = Modifier.size(48.dp).appGlassCard(CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            AppIconButton(
                onClick = onBack,
                icon = Icons.Rounded.Close,
                contentDescription = stringResource(R.string.action_close),
                tint = contentColor,
            )
        }

        Text(
            text = if (isEditing) stringResource(R.string.add_edit_title) else stringResource(R.string.add_new_title),
            style = MaterialTheme.typography.titleLarge.copy(fontWeight = FontWeight.Bold),
            color = contentColor,
            modifier = Modifier.weight(1f).padding(horizontal = 12.dp),
        )
    }
}

@Composable
private fun ObsidianFieldGroup(content: @Composable ColumnScope.() -> Unit) {
    Box(
        modifier = Modifier
            .padding(horizontal = AppSpacing.md, vertical = AppSpacing.xxs)
            .appGlassCard(shape = RoundedCornerShape(AppRadius.card)),
    ) {
        Column(content = content)
    }
}

@Composable
private fun DatePickerRow(dateMillis: Long, accentColor: Color, onClick: () -> Unit) {
    val dateLabel = formatRelativeTimestamp(LocalContext.current, dateMillis)
    val pickerLabel = stringResource(R.string.add_date_label)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .smoothClickable { onClick() }
            .semantics {
                role = Role.Button
                contentDescription = "$pickerLabel: $dateLabel"
            }
            .padding(horizontal = AppSpacing.md, vertical = AppSpacing.sm),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Box(
            modifier = Modifier.size(36.dp).appGlassCard(CircleShape),
            contentAlignment = Alignment.Center
        ) {
            Icon(Icons.Rounded.Event, null, tint = accentColor, modifier = Modifier.size(18.dp))
        }
        Spacer(modifier = Modifier.width(16.dp))
        Column(modifier = Modifier.weight(1f)) {
            Text(stringResource(R.string.add_date_label), style = ObsidianTokens.labelStyle())
            Text(
                dateLabel,
                style = MaterialTheme.typography.bodyLarge.copy(fontWeight = FontWeight.SemiBold),
                color = MaterialTheme.colorScheme.onSurface,
            )
        }
        Icon(Icons.Rounded.ArrowDropDown, null, tint = ObsidianTokens.slate())
    }
}

@Composable
private fun ObsidianNoteField(
    remark: String,
    onRemarkChange: (String) -> Unit,
    accentColor: Color,
    ) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = AppSpacing.md, vertical = AppSpacing.sm),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Box(
            modifier = Modifier.size(36.dp).appGlassCard(CircleShape),
            contentAlignment = Alignment.Center
        ) {
            Icon(Icons.Rounded.EditNote, null, tint = accentColor, modifier = Modifier.size(20.dp))
        }
        Spacer(modifier = Modifier.width(16.dp))
        Column(modifier = Modifier.weight(1f)) {
            val noteLabel = stringResource(R.string.add_note_label)
            Text(
                text = noteLabel,
                modifier = Modifier.semantics { hideFromAccessibility() },
                style = ObsidianTokens.labelStyle(),
            )
            Row(
                modifier = Modifier.heightIn(min = 48.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                NoteEditor(
                    remark = remark,
                    onRemarkChange = onRemarkChange,
                    label = noteLabel,
                    accentColor = accentColor,
                    modifier = Modifier.weight(1f).heightIn(min = 48.dp),
                )
                if (remark.isNotEmpty()) {
                    AppIconButton(
                        onClick = { onRemarkChange("") },
                        icon = Icons.Rounded.Cancel,
                        contentDescription = stringResource(R.string.action_clear),
                        tint = ObsidianTokens.slate().copy(alpha = 0.4f),
                    )
                }
            }
        }
    }
}

@Composable
private fun NoteEditor(
    remark: String,
    onRemarkChange: (String) -> Unit,
    label: String,
    accentColor: Color,
    modifier: Modifier,
) {
    val currentRemark by rememberUpdatedState(remark)
    val updateRemark by rememberUpdatedState(onRemarkChange)
    val textColor = MaterialTheme.colorScheme.onSurface.toArgb()
    val fontSize = MaterialTheme.typography.bodyLarge.fontSize
    val density = LocalDensity.current
    val fontSizePx = with(density) { fontSize.toPx() }
    val minHeightPx = with(density) { 48.dp.roundToPx() }

    Box(
        modifier = modifier,
        contentAlignment = Alignment.CenterStart,
        propagateMinConstraints = true,
    ) {
        if (remark.isEmpty()) {
            Text(
                text = stringResource(R.string.add_note_placeholder),
                modifier = Modifier.semantics { hideFromAccessibility() },
                style = MaterialTheme.typography.bodyLarge,
                color = ObsidianTokens.slate().copy(alpha = 0.5f),
            )
        }
        AndroidView(
            modifier = Modifier.fillMaxWidth(),
            factory = { context ->
                EditText(context).apply {
                    background = null
                    setPadding(0, 0, 0, 0)
                    minHeight = minHeightPx
                    gravity = Gravity.START or Gravity.CENTER_VERTICAL
                    maxLines = 4
                    setHorizontallyScrolling(false)
                    // Raw input type without TYPE_TEXT_FLAG_MULTI_LINE preserves soft-wrapping
                    // up to maxLines while keeping the keyboard's Done action button.
                    setRawInputType(InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES)
                    imeOptions = EditorInfo.IME_ACTION_DONE
                    includeFontPadding = false
                    typeface = ResourcesCompat.getFont(context, R.font.inter_semibold)
                    // The native hint labels the editable node. Compose draws the placeholder.
                    setHintTextColor(android.graphics.Color.TRANSPARENT)
                    setOnEditorActionListener { v, actionId, _ ->
                        if (actionId == EditorInfo.IME_ACTION_DONE) {
                            v.clearFocus()
                            val imm = v.context.getSystemService(InputMethodManager::class.java)
                            imm?.hideSoftInputFromWindow(v.windowToken, 0)
                            true
                        } else {
                            false
                        }
                    }
                    doAfterTextChanged { editable ->
                        val value = editable.toString()
                        if (value != currentRemark) updateRemark(value)
                    }
                }
            },
            update = { editor ->
                editor.hint = label
                editor.minHeight = minHeightPx
                editor.setTextColor(textColor)
                editor.setTextSize(TypedValue.COMPLEX_UNIT_PX, fontSizePx)
                editor.textCursorDrawable?.mutate()?.setTint(accentColor.toArgb())
                if (editor.text.toString() != remark) {
                    editor.setText(remark)
                    editor.setSelection(remark.length)
                }
            },
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ObsidianCategoryHeader(onManage: () -> Unit, onSearch: (() -> Unit)?, highlight: Boolean) {
    FlowRow(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = AppSpacing.md),
        itemVerticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween
    ) {
        Text(
            text = stringResource(R.string.add_category_label),
            style = MaterialTheme.typography.bodyMedium,
            color = if (highlight) ObsidianTokens.expenseText() else ObsidianTokens.slate(),
        )
        Row(verticalAlignment = Alignment.CenterVertically) {
            if (onSearch != null) {
                AppIconButton(
                    onClick = onSearch,
                    icon = Icons.Rounded.Search,
                    contentDescription = stringResource(R.string.add_search_categories),
                    tint = ObsidianTokens.slate(),
                )
            }
            AppTextButton(
                onClick = onManage,
                text = stringResource(R.string.add_manage),
                contentColor = MaterialTheme.colorScheme.primary,
            )
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun TransactionCategorySearch(
    categories: List<Category>,
    onDismiss: () -> Unit,
    onSelect: (Category) -> Unit,
) {
    var query by remember { mutableStateOf("") }
    val focusManager = LocalFocusManager.current
    val focusRequester = remember { FocusRequester() }
    val results = remember(categories, query) {
        categories.filter { it.name.contains(query.trim(), ignoreCase = true) }
    }
    LaunchedEffect(focusRequester) {
        focusRequester.requestFocus()
    }
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = rememberFullSheetState(),
        containerColor = appSheetContainerColor(),
        scrimColor = appSheetScrimColor(),
        contentWindowInsets = { appSheetWindowInsets() },
        dragHandle = { AppSheetDragHandle() },
        shape = AppSheetShape,
    ) {
        Column(
            Modifier
                .fillMaxWidth()
                .sheetImeAndNavBarPadding()
                .padding(horizontal = AppSpacing.base)
                .padding(bottom = AppSpacing.lg),
            verticalArrangement = Arrangement.spacedBy(AppSpacing.sm),
        ) {
            OutlinedTextField(
                value = query,
                onValueChange = { query = it },
                label = { Text(stringResource(R.string.add_search_categories)) },
                leadingIcon = {
                    Icon(
                        imageVector = Icons.Rounded.Search,
                        contentDescription = null,
                        modifier = Modifier.size(AppIconSize.md),
                    )
                },
                trailingIcon = if (query.isNotEmpty()) {
                    {
                        AppIconButton(
                            onClick = { query = "" },
                            icon = Icons.Rounded.Close,
                            contentDescription = stringResource(R.string.action_clear),
                            tint = readableSecondaryColor(),
                        )
                    }
                } else null,
                modifier = Modifier
                    .fillMaxWidth()
                    .focusRequester(focusRequester),
                colors = appTextFieldColors(),
                shape = RoundedCornerShape(AppRadius.interactive),
                singleLine = true,
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                keyboardActions = KeyboardActions(onSearch = { focusManager.clearFocus() }),
            )
            if (results.isEmpty()) {
                Text(
                    text = stringResource(R.string.add_no_matching_categories),
                    style = MaterialTheme.typography.bodyMedium,
                    modifier = Modifier.padding(vertical = AppSpacing.md),
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            } else {
                LazyColumn(
                    modifier = Modifier.heightIn(max = 320.dp),
                    verticalArrangement = Arrangement.spacedBy(AppSpacing.xxs),
                ) {
                    items(results, key = { it.id }) { category ->
                        val catColor = colorIntToCompose(category.colorInt)
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 48.dp)
                                .clip(RoundedCornerShape(AppRadius.interactive))
                                .smoothClickable { onSelect(category) }
                                .padding(horizontal = AppSpacing.sm, vertical = AppSpacing.xs),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(AppSpacing.sm),
                        ) {
                            Box(
                                modifier = Modifier
                                    .size(34.dp)
                                    .clip(CircleShape)
                                    .background(catColor.copy(alpha = 0.16f)),
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(
                                    imageVector = iconForCategory(category.iconName, category.name),
                                    contentDescription = null,
                                    tint = catColor,
                                    modifier = Modifier.size(AppIconSize.sm),
                                )
                            }
                            Text(
                                text = category.name,
                                style = MaterialTheme.typography.bodyLarge,
                                color = MaterialTheme.colorScheme.onSurface,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f),
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ObsidianCategorySlider(
    categories: List<Category>,
    selectedCategory: Category?,
    onCategorySelected: (Category) -> Unit,
    onAddCategory: () -> Unit
) {
    val listState = rememberLazyListState()
    val largeText = LocalDensity.current.fontScale > 1.3f

    LaunchedEffect(selectedCategory) {
        selectedCategory?.let { sel ->
            val index = categories.indexOfFirst { it.id == sel.id }
            if (index >= 0) {
                listState.animateScrollToItem(index)
            }
        }
    }

    LazyRow(
        state = listState,
        modifier = Modifier
            .fillMaxWidth()
            .graphicsLayer { compositingStrategy = CompositingStrategy.Offscreen }
            .drawWithContent {
                drawContent()
                drawRect(
                    brush = Brush.horizontalGradient(
                        0f to Color.Transparent,
                        0.05f to Color.Black,
                        0.95f to Color.Black,
                        1f to Color.Transparent
                    ),
                    blendMode = BlendMode.DstIn
                )
            },
        contentPadding = PaddingValues(horizontal = 16.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp)
    ) {
        items(categories, key = { it.id }) { category ->
            val isSelected = selectedCategory?.id == category.id
            val categoryColor = colorIntToCompose(category.colorInt)

            // Choosing a category is mandatory — you cannot save without one — but
            // the selected state was a 15%-alpha fill behind a half-transparent
            // hairline, which is close to invisible against a dark background with
            // several similarly-coloured chips in a row. Selection now reads at a
            // glance: a solid-enough tint, a full-strength border, and a filled icon.
            val animatedAlpha by animateFloatAsState(
                targetValue = if (isSelected) 0.24f else 0.0f,
                label = "categoryAlpha"
            )
            val animatedBorderWidth by animateDpAsState(
                targetValue = if (isSelected) 2.dp else 0.dp,
                label = "categoryBorder"
            )
            val borderColor by animateColorAsState(
                targetValue = if (isSelected) categoryColor else Color.Transparent,
                label = "categoryBorderColor"
            )

            Column(
                modifier = Modifier
                    .widthIn(
                        min = if (largeText) 112.dp else 64.dp,
                        max = if (largeText) 216.dp else 112.dp,
                    )
                    .clip(RoundedCornerShape(AppRadius.interactive))
                    .background(categoryColor.copy(alpha = animatedAlpha))
                    .border(
                        animatedBorderWidth,
                        borderColor,
                        RoundedCornerShape(AppRadius.interactive)
                    )
                    .smoothClickable { onCategorySelected(category) }
                    .semantics { selected = isSelected }
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Center
            ) {
                Box(
                    modifier = Modifier
                        .size(40.dp)
                        .then(
                            if (isSelected) {
                                Modifier
                                    .clip(CircleShape)
                                    .background(categoryColor)
                            } else {
                                Modifier.appGlassCard(CircleShape)
                            }
                        ),
                    contentAlignment = Alignment.Center
                ) {
                    Icon(
                        imageVector = iconForCategory(category.iconName, category.name),
                        contentDescription = null,
                        tint = if (isSelected) contrastColorOn(categoryColor) else categoryColor,
                        modifier = Modifier.size(20.dp)
                    )
                }
                Spacer(modifier = Modifier.height(4.dp))
                Text(
                    text = category.name,
                    style = MaterialTheme.typography.labelSmall.copy(
                        fontWeight = FontWeight.Medium,
                        hyphens = Hyphens.Auto,
                        lineBreak = LineBreak.Paragraph,
                    ),
                    color = if (isSelected) MaterialTheme.colorScheme.onSurface else ObsidianTokens.slate(),
                    textAlign = TextAlign.Center,
                    maxLines = if (largeText) Int.MAX_VALUE else 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        
        item {
            Box(
                modifier = Modifier
                    .size(56.dp)
                    .clip(RoundedCornerShape(AppRadius.interactive))
                    .smoothClickable { onAddCategory() },
                contentAlignment = Alignment.Center
            ) {
                Icon(Icons.Rounded.Add, stringResource(R.string.add_new_category), tint = navigationInactiveColor())
            }
        }
    }
}

@Composable
private fun ObsidianNumpadContainer(
    amountText: String,
    currencyCode: String,
    transactionType: TransactionType,
    canSave: Boolean,
    hasAmount: Boolean,
    hasCategory: Boolean,
    isEditing: Boolean,
    onKeyPress: (String) -> Unit,
    onBackspace: () -> Unit,
    onClear: () -> Unit,
    onSave: () -> Unit,
) {
    val haptics = rememberAppHaptics()
    val keys = listOf(
        listOf("1", "2", "3"),
        listOf("4", "5", "6"),
        listOf("7", "8", "9"),
        listOf(CurrencyUtils.decimalSeparator().toString(), "0", "back")
    )

    // One accent for the whole block: the amount and the save button should agree
    // about what kind of transaction is being entered.
    val accentColor = when (transactionType) {
        TransactionType.INCOME -> ObsidianTokens.income()
        TransactionType.TRANSFER -> ObsidianTokens.transfer()
        else -> ObsidianTokens.expense()
    }
    // The amount is ink on the form surface; the button below keeps the fill.
    val accentTextColor = when (transactionType) {
        TransactionType.INCOME -> ObsidianTokens.incomeText()
        TransactionType.TRANSFER -> ObsidianTokens.transfer()
        else -> ObsidianTokens.expenseText()
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .appGlassCard(
                shape = RoundedCornerShape(
                    topStart = AppRadius.card,
                    topEnd = AppRadius.card,
                    bottomStart = 0.dp,
                    bottomEnd = 0.dp,
                ),
            )
            .navigationBarsPadding()
            .padding(bottom = AppSpacing.sm)
    ) {
        val amountInteractionSource = remember { MutableInteractionSource() }
        val amountPressed by amountInteractionSource.collectIsPressedAsState()
        val amountScale by animateFloatAsState(
            targetValue = if (amountPressed) 0.95f else 1f,
            animationSpec = AppSpringSnappy,
            label = "amountScale"
        )

        // The amount is what this screen exists to capture, but it used to read as
        // one of the quietest things on it: displayMedium, dimmed to slate, with a
        // currency symbol almost the same size competing beside it. It is now the
        // largest element, carries the type accent once it has a value, and drops
        // the symbol to a clearly subordinate size aligned to the digits' baseline.
        val amountColor by animateColorAsState(
            targetValue = if (hasAmount) accentTextColor else ObsidianTokens.slate().copy(alpha = 0.35f),
            label = "amountColor",
        )

        val isGerman = LocalConfiguration.current.locales[0].language == "de"
        val symbol = CurrencyUtils.symbolFor(currencyCode)
        val accessibleAmount = if (isGerman) "$amountText $symbol" else "$symbol$amountText"

        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = AppSpacing.md, vertical = 10.dp)
                .graphicsLayer {
                    scaleX = amountScale
                    scaleY = amountScale
                }
                .semantics(mergeDescendants = true) {
                    contentDescription = accessibleAmount
                },
            horizontalArrangement = Arrangement.Center,
            verticalAlignment = Alignment.CenterVertically
        ) {
            if (!isGerman) {
                Text(
                    text = symbol,
                    style = MaterialTheme.typography.titleMedium.copy(
                        fontWeight = FontWeight.SemiBold,
                        color = amountColor.copy(alpha = 0.72f),
                    ),
                    maxLines = 1,
                    softWrap = false,
                    modifier = Modifier.padding(end = 6.dp)
                )
            }
            // maxLines = 1 with no room to shrink clipped "1104064,70" to "110406" on a
            // narrow phone: the amount being entered must always show every digit even at 2x font scale.
            AutoScalingText(
                text = amountText,
                style = MaterialTheme.typography.displayLarge.copy(
                    fontWeight = FontWeight.Bold,
                    fontFeatureSettings = "tnum"
                ),
                minFontSize = 12.sp,
                color = amountColor,
                modifier = Modifier.weight(1f, fill = false),
            )
            if (isGerman) {
                Text(
                    text = symbol,
                    style = MaterialTheme.typography.titleMedium.copy(
                        fontWeight = FontWeight.SemiBold,
                        color = amountColor.copy(alpha = 0.72f),
                    ),
                    maxLines = 1,
                    softWrap = false,
                    modifier = Modifier.padding(start = 6.dp)
                )
            }
            if (hasAmount) {
                Spacer(modifier = Modifier.width(6.dp))
                AppIconButton(
                    onClick = {
                        haptics.light()
                        onClear()
                    },
                    icon = Icons.Rounded.Close,
                    contentDescription = stringResource(R.string.add_clear_amount),
                    tint = ObsidianTokens.slate(),
                )
            }
        }

        // The quick-add row, the amount and the keypad used to run together inside one
        // undivided glass slab. A hairline under the amount separates what you are
        // entering from what you enter it with, without adding another card.
        HorizontalDivider(
            modifier = Modifier.padding(horizontal = 16.dp),
            color = ObsidianTokens.hairline(),
            thickness = 0.5.dp,
        )

        Spacer(modifier = Modifier.height(8.dp))

        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            keys.forEach { row ->
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    row.forEach { key ->
                        ObsidianKey(
                            key = key,
                            modifier = Modifier.weight(1f),
                            onPress = {
                                if (key == "back") onBackspace() else onKeyPress(key)
                            },
                            onLongPress = if (key == "back") onClear else null
                        )
                    }
                }
            }
        }

        Spacer(modifier = Modifier.height(AppSpacing.sm))

        // A disabled button that only says "CONFIRM TRANSACTION" tells you nothing
        // about why it will not work. Both preconditions are already known here, so
        // the label states the next step instead — amount first, since that is the
        // field the numpad below is for.
        val saveLabel = when {
            canSave && isEditing -> stringResource(R.string.add_save_changes)
            canSave -> stringResource(R.string.add_confirm_transaction)
            !hasAmount -> stringResource(R.string.add_needs_amount)
            !hasCategory -> stringResource(R.string.add_needs_category)
            else -> stringResource(R.string.add_confirm_transaction)
        }
        AppButton(
            onClick = onSave,
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 56.dp)
                .padding(horizontal = 16.dp)
                .glassShine(canSave),
            enabled = canSave,
            containerColor = accentColor,
            contentColor = contrastColorOn(accentColor),
        ) {
            AutoScalingText(
                text = saveLabel,
                style = TextStyle(fontWeight = FontWeight.Bold, fontSize = 15.sp, letterSpacing = 0.2.sp),
                minFontSize = 12.sp,
            )
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun ObsidianKey(
    key: String,
    modifier: Modifier,
    onPress: () -> Unit,
    onLongPress: (() -> Unit)? = null
) {
    val isBack = key == "back"
    val haptics = rememberAppHaptics()
    
    // Bare keys: no fill, no border, no specular, no shine sweep. Twelve tiles of
    // chrome made the pad the loudest thing on the sheet, and each one ran its own
    // endless shine animation for as long as the sheet was open. The digits carry
    // themselves; clip only so the press ripple stays inside the key's corners.
    val keyBg = MaterialTheme.colorScheme.surfaceVariant
    val clearAllLabel = stringResource(R.string.add_clear_all)
    Box(
        modifier = modifier
            .heightIn(min = 48.dp)
            .clip(RoundedCornerShape(AppRadius.interactive))
            .background(keyBg)
            .border(
                0.5.dp,
                ObsidianTokens.hairline(),
                RoundedCornerShape(AppRadius.interactive)
            )
            .semantics { role = Role.Button }
            .combinedClickable(
                onClick = {
                    haptics.light()
                    onPress()
                },
                onLongClickLabel = if (onLongPress != null) clearAllLabel else null,
                onLongClick = onLongPress?.let {
                    {
                        haptics.medium()
                        it()
                    }
                }
            ),
        contentAlignment = Alignment.Center
    ) {
        if (isBack) {
            Icon(
                Icons.AutoMirrored.Rounded.Backspace,
                contentDescription = stringResource(R.string.add_backspace),
                tint = ObsidianTokens.slate(),
                modifier = Modifier.size(21.dp)
            )
        } else {
            Text(
                text = key,
                style = MaterialTheme.typography.titleLarge.copy(
                    fontWeight = FontWeight.Medium,
                    fontFeatureSettings = "tnum"
                ),
                color = MaterialTheme.colorScheme.onSurface
            )
        }
    }
}

