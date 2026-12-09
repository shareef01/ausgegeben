package com.aus.ausgegeben.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.aus.ausgegeben.R
import com.aus.ausgegeben.data.AppRepository
import com.aus.ausgegeben.data.entity.Category
import com.aus.ausgegeben.ui.TransactionType
import com.aus.ausgegeben.ui.label
import com.aus.ausgegeben.ui.theme.*
import com.aus.ausgegeben.util.argbColorsMatch
import com.aus.ausgegeben.util.CategoryValidator
import com.aus.ausgegeben.util.CategoryColorPaletteInts
import com.aus.ausgegeben.util.CategoryIconOptions
import com.aus.ausgegeben.util.defaultIconKeyForName
import com.aus.ausgegeben.util.colorIntToCompose
import com.aus.ausgegeben.util.iconForCategory
import com.aus.ausgegeben.util.iconTintOnCategoryFill
import com.aus.ausgegeben.util.nearestPaletteColorInt
import com.aus.ausgegeben.util.normalizeArgbInt

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun CategoryEditorDialog(
    onDismiss: () -> Unit,
    onConfirm: (name: String, transactionType: String, colorInt: Int, iconName: String) -> Unit,
    initialCategory: Category? = null,
    lockTransactionType: TransactionType? = null,
    title: String? = null
) {
    CategoryEditorSheet(
        onDismiss = onDismiss,
        onConfirm = onConfirm,
        initialCategory = initialCategory,
        lockTransactionType = lockTransactionType,
        title = title
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun CategoryEditorSheet(
    onDismiss: () -> Unit,
    onConfirm: (name: String, transactionType: String, colorInt: Int, iconName: String) -> Unit,
    initialCategory: Category? = null,
    lockTransactionType: TransactionType? = null,
    title: String? = null
) {
    var name by remember(initialCategory) { mutableStateOf(initialCategory?.name ?: "") }
    var selectedType by remember(initialCategory, lockTransactionType) {
        mutableStateOf(
            lockTransactionType
                ?: TransactionType.fromKey(
                    initialCategory?.transactionType ?: TransactionType.EXPENSE.storageKey
                )
        )
    }
    var selectedColor by remember(initialCategory) {
        mutableIntStateOf(
            initialCategory?.colorInt?.let { nearestPaletteColorInt(it) }
                ?: CategoryColorPaletteInts.first()
        )
    }
    var selectedIconKey by remember(initialCategory) {
        mutableStateOf(
            initialCategory?.iconName?.takeIf { it.isNotBlank() && it != "category" }
                ?: initialCategory?.let { defaultIconKeyForName(it.name) }
                ?: "category"
        )
    }

    LaunchedEffect(name) {
        if (initialCategory == null && name.isNotBlank() && selectedIconKey == "category") {
            selectedIconKey = defaultIconKeyForName(name)
        }
    }

    val sheetState = rememberFullSheetState()
    val previewColor = colorIntToCompose(selectedColor)
    val isValidName = remember(name) { CategoryValidator.isValid(name) }
    val sanitizedName = remember(name) { CategoryValidator.sanitize(name) }
    val canSave = isValidName
    val isNameInvalid = name.isNotBlank() && !isValidName
    val resolvedTitle = title ?: stringResource(
        if (initialCategory == null) R.string.category_new_title else R.string.category_edit_title
    )
    val previewNamePlaceholder = stringResource(R.string.category_preview_name)
    val typeSegmentLabels = TransactionType.entries.map { it.label() }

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
            SignatureText(
                text = resolvedTitle,
                style = MaterialTheme.typography.titleLarge.copy(fontWeight = FontWeight.Bold),
            )

            Spacer(modifier = Modifier.height(AppSpacing.base))

            CategoryPreview(
                name = sanitizedName.ifBlank { name.ifBlank { previewNamePlaceholder } },
                color = previewColor,
                iconKey = selectedIconKey,
                isPlaceholder = sanitizedName.isBlank() && name.isBlank(),
                previewLabel = stringResource(R.string.category_preview)
            )

            Spacer(modifier = Modifier.height(AppSpacing.lg))

            Text(
                text = stringResource(R.string.category_name_label),
                style = sectionLabelStyle(),
                color = readableSecondaryColor(),
            )
            Spacer(modifier = Modifier.height(AppSpacing.xs))
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp)
                    .clip(RoundedCornerShape(AppRadius.interactive))
                    .appGlassCard(shape = RoundedCornerShape(AppRadius.interactive))
                    .then(
                        if (isNameInvalid) Modifier.border(1.dp, MaterialTheme.colorScheme.error.copy(alpha = 0.7f), RoundedCornerShape(AppRadius.interactive))
                        else Modifier
                    )
                    .padding(horizontal = AppSpacing.md, vertical = AppSpacing.sm),
                contentAlignment = Alignment.CenterStart,
            ) {
                val nameField = rememberSyncedTextField(name) { name = it }
                val namePlaceholder = stringResource(R.string.category_name_placeholder)
                val namePlaceholderColor = readableSecondaryColor().copy(alpha = 0.6f)
                BasicTextField(
                    state = nameField.state,
                    inputTransformation = nameField.inputTransformation,
                    textStyle = MaterialTheme.typography.bodyLarge.copy(
                        color = MaterialTheme.colorScheme.onBackground
                    ),
                    cursorBrush = SolidColor(MaterialTheme.colorScheme.primary),
                    lineLimits = TextFieldLineLimits.SingleLine,
                    keyboardOptions = KeyboardOptions(
                        capitalization = KeyboardCapitalization.Sentences,
                        imeAction = ImeAction.Done,
                    ),
                    onKeyboardAction = { focusManager.clearFocus() },
                    modifier = Modifier.fillMaxWidth(),
                    decorator = { inner ->
                        if (nameField.state.text.isEmpty()) {
                            Text(
                                namePlaceholder,
                                style = MaterialTheme.typography.bodyLarge,
                                color = namePlaceholderColor
                            )
                        }
                        inner()
                    }
                )
            }

            if (isNameInvalid) {
                Spacer(modifier = Modifier.height(4.dp))
                Text(
                    text = stringResource(R.string.category_error_add_failed),
                    style = MaterialTheme.typography.labelSmall,
                    color = financeExpenseTextColor(),
                    modifier = Modifier.padding(start = AppSpacing.xs)
                )
            }

            if (initialCategory == null && lockTransactionType == null) {
                Spacer(modifier = Modifier.height(AppSpacing.base))
                Text(
                    text = stringResource(R.string.category_type_label),
                    style = sectionLabelStyle(),
                    color = readableSecondaryColor(),
                )
                Spacer(modifier = Modifier.height(AppSpacing.xs))
                IosSegmentedControl(
                    options = typeSegmentLabels,
                    selectedIndex = TransactionType.entries.indexOf(selectedType).coerceAtLeast(0),
                    onSelected = { selectedType = TransactionType.entries[it] }
                )
            }

            Spacer(modifier = Modifier.height(AppSpacing.base))
            Text(
                text = stringResource(R.string.category_icon_label),
                style = sectionLabelStyle(),
                color = readableSecondaryColor(),
            )
            Spacer(modifier = Modifier.height(AppSpacing.xs))
            IconPickerGrid(
                selectedKey = selectedIconKey,
                previewColor = previewColor,
                onSelect = { selectedIconKey = it }
            )

            Spacer(modifier = Modifier.height(AppSpacing.base))
            Text(
                text = stringResource(R.string.category_color_label),
                style = sectionLabelStyle(),
                color = readableSecondaryColor(),
            )
            Spacer(modifier = Modifier.height(AppSpacing.xs))
            ColorPickerGrid(
                selectedColor = selectedColor,
                onSelect = { selectedColor = it }
            )

            Spacer(modifier = Modifier.height(AppSpacing.lg))

            SheetConfirmActions(
                onDismiss = onDismiss,
                onConfirm = {
                    if (canSave) {
                        onConfirm(
                            sanitizedName,
                            selectedType.storageKey,
                            normalizeArgbInt(selectedColor),
                            selectedIconKey
                        )
                    }
                },
                confirmLabel = stringResource(
                    if (initialCategory == null) {
                        R.string.category_add_button
                    } else {
                        R.string.category_save_changes
                    }
                ),
                confirmEnabled = canSave,
            )
        }
    }
}

@Composable
private fun IconPickerGrid(
    selectedKey: String,
    previewColor: Color,
    onSelect: (String) -> Unit
) {
    Column(
        verticalArrangement = Arrangement.spacedBy(8.dp),
        modifier = Modifier.selectableGroup(),
    ) {
        CategoryIconOptions.chunked(6).forEach { row ->
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                row.forEach { option ->
                    val selected = selectedKey == option.key
                    val tileColor = if (selected) previewColor else MaterialTheme.colorScheme.surfaceVariant
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .aspectRatio(1f)
                            .clip(RoundedCornerShape(12.dp))
                            .background(if (selected) tileColor else tileColor.copy(alpha = 0.7f))
                            .then(
                                if (selected) Modifier.border(2.dp, MaterialTheme.colorScheme.onSurface, RoundedCornerShape(12.dp))
                                else Modifier.border(1.dp, appDividerColor(), RoundedCornerShape(12.dp))
                            )
                            // Selectable, not just clickable, so TalkBack announces which
                            // icon is the current one.
                            .selectable(
                                selected = selected,
                                role = Role.RadioButton,
                                onClick = { onSelect(option.key) },
                            ),
                        contentAlignment = Alignment.Center
                    ) {
                        Icon(
                            option.icon,
                            contentDescription = option.label,
                            tint = if (selected) iconTintOnCategoryFill(previewColor)
                            else MaterialTheme.colorScheme.onSurface,
                            modifier = Modifier.size(22.dp)
                        )
                    }
                }
                repeat(6 - row.size) {
                    Spacer(modifier = Modifier.weight(1f))
                }
            }
        }
    }
}

@Composable
private fun ColorPickerGrid(
    selectedColor: Int,
    onSelect: (Int) -> Unit
) {
    // Each swatch is a weighted cell with a 48dp touch target and the colour drawn up to 36dp
    // inside it. Fixed 36dp circles needed 358dp per row of eight; the sheet leaves 320dp on a
    // 360dp phone, so Row measured the eighth swatch at zero width and two of the sixteen
    // colours could not be picked (and were clipped on a 393dp Pixel).
    val total = CategoryColorPaletteInts.size
    Column(
        verticalArrangement = Arrangement.spacedBy(4.dp),
        modifier = Modifier.selectableGroup(),
    ) {
        CategoryColorPaletteInts.chunked(8).forEachIndexed { rowIndex, row ->
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(4.dp)
            ) {
                row.forEachIndexed { columnIndex, intColor ->
                    val paletteColor = colorIntToCompose(intColor)
                    val selected = argbColorsMatch(selectedColor, intColor)
                    val description = stringResource(
                        R.string.category_color_option,
                        rowIndex * 8 + columnIndex + 1,
                        total,
                    )
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .heightIn(min = 48.dp)
                            .selectable(
                                selected = selected,
                                role = Role.RadioButton,
                                onClick = { onSelect(intColor) },
                            )
                            .semantics { contentDescription = description },
                        contentAlignment = Alignment.Center
                    ) {
                        Box(
                            modifier = Modifier
                                .sizeIn(maxWidth = 36.dp, maxHeight = 36.dp)
                                .fillMaxWidth()
                                .aspectRatio(1f)
                                .clip(CircleShape)
                                .background(paletteColor)
                                .then(
                                    // onSurface rather than white: a white ring vanished against
                                    // the light swatches and the light sheet.
                                    if (selected) {
                                        Modifier.border(3.dp, MaterialTheme.colorScheme.onSurface, CircleShape)
                                    } else {
                                        Modifier
                                    }
                                ),
                            contentAlignment = Alignment.Center
                        ) {
                            if (selected) {
                                Icon(
                                    Icons.Rounded.Check,
                                    contentDescription = null,
                                    tint = iconTintOnCategoryFill(paletteColor),
                                    modifier = Modifier.size(18.dp)
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun CategoryPreview(
    name: String,
    color: Color,
    iconKey: String,
    isPlaceholder: Boolean,
    previewLabel: String
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(18.dp))
            .background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.35f))
            .padding(16.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Box(
            modifier = Modifier
                .size(56.dp)
                .shadow(8.dp, CircleShape, ambientColor = color.copy(alpha = 0.3f))
                .clip(CircleShape)
                .background(color),
            contentAlignment = Alignment.Center
        ) {
            Icon(
                iconForCategory(iconKey, name),
                contentDescription = null,
                tint = iconTintOnCategoryFill(color),
                modifier = Modifier.size(28.dp)
            )
        }
        Spacer(modifier = Modifier.width(16.dp))
        Column {
            Text(
                text = name,
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.SemiBold,
                color = if (isPlaceholder) {
                    MaterialTheme.colorScheme.onSurfaceVariant
                } else {
                    MaterialTheme.colorScheme.onBackground
                }
            )
            Text(
                text = previewLabel,
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun CategoryManageSheet(
    categories: List<Category>,
    transactionType: TransactionType,
    onDismiss: () -> Unit,
    onAddCategory: () -> Unit,
    onEditCategory: (Category) -> Unit,
    onDeleteCategory: (Category) -> Unit,
    onMoveCategory: (Category, Boolean) -> Unit,
    onDeduplicate: (() -> Unit)? = null,
    isReordering: Boolean = false
) {
    val sheetState = rememberFullSheetState()
    val typeLabel = transactionType.label()
    var showDeduplicateConfirm by remember { mutableStateOf(false) }
    val visibleCategories = remember(categories, transactionType) {
        categories
            .filter { it.id != AppRepository.UNCATEGORIZED_ID && it.transactionType == transactionType.storageKey }
            .sortedWith(compareBy({ it.sortOrder }, { it.id }))
    }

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
                .padding(horizontal = AppSpacing.base)
                .padding(bottom = AppSpacing.lg)
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    SignatureText(
                        text = stringResource(R.string.category_manage_title),
                        style = MaterialTheme.typography.titleLarge.copy(fontWeight = FontWeight.Bold),
                    )
                    Text(
                        stringResource(
                            R.string.category_manage_subtitle,
                            typeLabel,
                            pluralStringResource(R.plurals.count_categories, visibleCategories.size, visibleCategories.size),
                        ),
                        style = MaterialTheme.typography.bodyMedium,
                        color = readableSecondaryColor()
                    )
                }

                if (onDeduplicate != null) {
                    AppIconButton(
                        onClick = { showDeduplicateConfirm = true },
                        icon = Icons.Rounded.CleaningServices,
                        contentDescription = stringResource(R.string.settings_deduplicate_label),
                        tint = MaterialTheme.colorScheme.primary,
                        modifier = Modifier.padding(end = AppSpacing.xxs)
                    )
                }

                AppButton(
                    onClick = onAddCategory,
                    containerColor = MaterialTheme.colorScheme.primary.copy(alpha = 0.15f),
                    contentColor = MaterialTheme.colorScheme.primary
                ) {
                    Icon(
                        Icons.Rounded.Add,
                        contentDescription = null,
                        modifier = Modifier.size(AppIconSize.sm)
                    )
                    Spacer(modifier = Modifier.width(AppSpacing.xxs))
                    Text(stringResource(R.string.category_new))
                }
            }

            Spacer(modifier = Modifier.height(AppSpacing.md))

            if (visibleCategories.isEmpty()) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(vertical = AppSpacing.xl),
                    horizontalAlignment = Alignment.CenterHorizontally
                ) {
                    Icon(
                        Icons.Rounded.Category,
                        contentDescription = null,
                        tint = readableSecondaryColor(),
                        modifier = Modifier.size(40.dp)
                    )
                    Spacer(modifier = Modifier.height(AppSpacing.sm))
                    Text(
                        stringResource(R.string.category_empty_title),
                        style = MaterialTheme.typography.titleMedium,
                        color = MaterialTheme.colorScheme.onBackground
                    )
                    Text(
                        stringResource(R.string.category_manage_empty_subtitle),
                        style = MaterialTheme.typography.bodyMedium,
                        color = readableSecondaryColor(),
                        textAlign = TextAlign.Center
                    )
                }
            } else {
                LazyColumn(
                    verticalArrangement = Arrangement.spacedBy(AppSpacing.xs),
                    modifier = Modifier.heightIn(max = 400.dp)
                ) {
                    itemsIndexed(visibleCategories, key = { _, c -> c.id }) { index, category ->
                        CategoryManageRow(
                            category = category,
                            canMoveUp = index > 0 && !isReordering,
                            canMoveDown = index < visibleCategories.lastIndex && !isReordering,
                            onEdit = { onEditCategory(category) },
                            onDelete = { onDeleteCategory(category) },
                            onMoveUp = { onMoveCategory(category, true) },
                            onMoveDown = { onMoveCategory(category, false) }
                        )
                    }
                }
            }
        }
    }

    if (showDeduplicateConfirm) {
        AppAlertDialog(
            onDismissRequest = { showDeduplicateConfirm = false },
            title = { Text(stringResource(R.string.category_deduplicate_title)) },
            text = { AppDialogBodyText(stringResource(R.string.category_deduplicate_message)) },
            confirmButton = {
                AppButton(
                    onClick = {
                        onDeduplicate?.invoke()
                        showDeduplicateConfirm = false
                    },
                    containerColor = MaterialTheme.colorScheme.primary,
                    contentColor = contrastColorOn(MaterialTheme.colorScheme.primary)
                ) {
                    Text(stringResource(R.string.category_deduplicate_confirm))
                }
            },
            dismissButton = {
                AppTextButton(
                    onClick = { showDeduplicateConfirm = false },
                    text = stringResource(R.string.action_cancel),
                    contentColor = MaterialTheme.colorScheme.onSurface
                )
            }
        )
    }
}

@Composable
private fun CategoryManageRow(
    category: Category,
    canMoveUp: Boolean,
    canMoveDown: Boolean,
    onEdit: () -> Unit,
    onDelete: () -> Unit,
    onMoveUp: () -> Unit,
    onMoveDown: () -> Unit
) {
    val categoryColor = colorIntToCompose(category.colorInt)
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(AppRadius.interactive))
            .appGlassCard(shape = RoundedCornerShape(AppRadius.interactive))
            .clickable(onClick = onEdit)
            .padding(start = AppSpacing.sm, end = AppSpacing.xxs, top = AppSpacing.sm, bottom = AppSpacing.xxs),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(end = AppSpacing.xs),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(AppSpacing.sm),
        ) {
            Box(
                modifier = Modifier
                    .size(36.dp)
                    .clip(CircleShape)
                    .background(categoryColor),
                contentAlignment = Alignment.Center
            ) {
                Icon(
                    iconForCategory(category),
                    contentDescription = null,
                    tint = iconTintOnCategoryFill(categoryColor),
                    modifier = Modifier.size(AppIconSize.sm)
                )
            }
            Text(
                text = category.name,
                style = MaterialTheme.typography.titleMedium,
                color = MaterialTheme.colorScheme.onBackground,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f)
            )
        }
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.End,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            AppIconButton(
                onClick = onMoveUp,
                enabled = canMoveUp,
                icon = Icons.Rounded.KeyboardArrowUp,
                contentDescription = "${stringResource(R.string.category_move_up)}: ${category.name}",
                tint = readableSecondaryColor(),
            )
            AppIconButton(
                onClick = onMoveDown,
                enabled = canMoveDown,
                icon = Icons.Rounded.KeyboardArrowDown,
                contentDescription = "${stringResource(R.string.category_move_down)}: ${category.name}",
                tint = readableSecondaryColor(),
            )
            AppIconButton(
                onClick = onEdit,
                icon = Icons.Rounded.Edit,
                contentDescription = "${stringResource(R.string.category_edit)}: ${category.name}",
                tint = MaterialTheme.colorScheme.primary,
            )
            AppIconButton(
                onClick = onDelete,
                icon = Icons.Rounded.Delete,
                contentDescription = "${stringResource(R.string.action_delete)}: ${category.name}",
                tint = financeExpenseTextColor(),
            )
        }
    }
}
