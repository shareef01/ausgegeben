package com.aus.ausgegeben.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.aus.ausgegeben.R
import com.aus.ausgegeben.data.AppRepository
import com.aus.ausgegeben.data.entity.Category
import com.aus.ausgegeben.ui.components.*
import com.aus.ausgegeben.ui.theme.*
import com.aus.ausgegeben.util.colorIntToCompose
import com.aus.ausgegeben.util.iconForCategory
import com.aus.ausgegeben.util.iconTintOnCategoryFill
import com.aus.ausgegeben.util.rememberAppHaptics
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun CategoryScreen(
    viewModel: CategoryViewModel,
    onBack: () -> Unit,
    onShowMessage: (String) -> Unit = {},
    modifier: Modifier = Modifier
) {
    val categories by viewModel.categories.collectAsStateWithLifecycle()
    val errorMessage by viewModel.errorMessage.collectAsStateWithLifecycle()
    val isReordering by viewModel.isReordering.collectAsStateWithLifecycle()
    LaunchedEffect(errorMessage) {
        val message = errorMessage
        if (message != null) {
            onShowMessage(message)
            viewModel.clearError()
        }
    }
    val categoriesByType = remember(categories) {
        TransactionType.entries.mapNotNull { type ->
            // Tie-broken by id so this matches CategoryViewModel.moveCategory exactly.
            // A plain sortedBy leaves equal sortOrder values in source order, which the
            // two could resolve differently — and then "move up" moves the wrong row.
            val items = categories
                .filter { it.id != AppRepository.UNCATEGORIZED_ID && it.transactionType == type.storageKey }
                .sortedWith(compareBy({ it.sortOrder }, { it.id }))
            if (items.isEmpty()) null else type to items
        }
    }
    var showEditorDialog by remember { mutableStateOf(false) }
    var editingCategory by remember { mutableStateOf<Category?>(null) }
    var categoryToDelete by remember { mutableStateOf<Category?>(null) }
    val haptics = rememberAppHaptics()
    val scope = rememberCoroutineScope()

    fun openAddCategory() {
        editingCategory = null
        showEditorDialog = true
    }

    BackHandler(onBack = onBack)

    AppScreen(aurora = true) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding()
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = AppSpacing.md, vertical = AppSpacing.sm),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(AppSpacing.sm),
            ) {
                Box(
                    modifier = Modifier
                        .size(48.dp)
                        .appGlassCard(CircleShape),
                    contentAlignment = Alignment.Center,
                ) {
                    AppIconButton(
                        onClick = onBack,
                        icon = Icons.AutoMirrored.Rounded.ArrowBack,
                        contentDescription = stringResource(R.string.action_back),
                    )
                }
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = stringResource(R.string.screen_categories),
                        style = MaterialTheme.typography.headlineMedium.copy(fontWeight = FontWeight.Bold),
                        color = MaterialTheme.colorScheme.onSurface,
                    )
                    Text(
                        text = categories.count { it.id != "0" }.let { pluralStringResource(R.plurals.category_total_count, it, it) },
                        style = MaterialTheme.typography.bodySmall,
                        color = readableSecondaryColor(),
                    )
                }

                AppButton(
                    onClick = {
                        haptics.light()
                        openAddCategory()
                    },
                    containerColor = MaterialTheme.colorScheme.primary.copy(alpha = 0.16f),
                    contentColor = MaterialTheme.colorScheme.primary,
                ) {
                    Icon(
                        Icons.Rounded.Add,
                        contentDescription = null,
                        modifier = Modifier.size(18.dp)
                    )
                    Spacer(modifier = Modifier.width(4.dp))
                    Text(stringResource(R.string.category_new))
                }
            }
            HorizontalDivider(
                thickness = 0.5.dp,
                color = appDividerColor(),
            )

            if (categoriesByType.isEmpty()) {
                Box(modifier = Modifier.weight(1f), contentAlignment = Alignment.Center) {
                    EmptyStateMessage(
                        icon = Icons.Rounded.Category,
                        title = stringResource(R.string.category_empty_title),
                        subtitle = stringResource(R.string.category_empty_subtitle),
                        actionLabel = stringResource(R.string.category_new),
                        onAction = { openAddCategory() }
                    )
                }
            } else {
                LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = tabScreenListBottomPadding()
                ) {
                    categoriesByType.forEachIndexed { sectionIndex, (type, typeCategories) ->
                        item(key = "header-${type.storageKey}") {
                            StaggeredEntrance(index = sectionIndex * 3) {
                                GroupedSectionLabel(text = type.localizedLabel(LocalContext.current))
                            }
                        }
                        itemsIndexed(typeCategories, key = { _, c -> c.id }) { index, category ->
                            StaggeredEntrance(index = sectionIndex * 3 + 1 + index) {
                                CategoryListItem(
                                    category = category,
                                    typeLabel = type.localizedLabel(LocalContext.current),
                                    canMoveUp = index > 0 && !isReordering,
                                    canMoveDown = index < typeCategories.lastIndex && !isReordering,
                                    onEdit = {
                                        editingCategory = category
                                        showEditorDialog = true
                                    },
                                    onDelete = { categoryToDelete = category },
                                    onMoveUp = { viewModel.moveCategory(category, true) },
                                    onMoveDown = { viewModel.moveCategory(category, false) },
                                    modifier = Modifier.padding(horizontal = AppSpacing.md, vertical = 4.dp)
                                )
                            }
                        }
                    }
                    item(key = "footer") { Spacer(Modifier.height(24.dp)) }
                }
            }
        }
    }

    if (showEditorDialog) {
        CategoryEditorDialog(
            initialCategory = editingCategory,
            onDismiss = {
                showEditorDialog = false
                editingCategory = null
            },
            onConfirm = { name, type, color, icon ->
                val editing = editingCategory
                showEditorDialog = false
                editingCategory = null
                scope.launch {
                    if (editing != null) {
                        viewModel.updateCategory(
                            editing.copy(name = name, transactionType = type, colorInt = color, iconName = icon),
                        )
                    } else {
                        viewModel.addCategory(name = name, iconName = icon, colorInt = color, transactionType = type)
                    }
                }
            }
        )
    }

    if (categoryToDelete != null) {
        val category = categoryToDelete!!
        var linkedCount by remember(category.id) { mutableIntStateOf(-1) }
        LaunchedEffect(category.id) {
            linkedCount = viewModel.countLinkedExpenses(category.id)
        }
        AppDestructiveConfirmDialog(
            onDismissRequest = { categoryToDelete = null },
            title = { Text(stringResource(R.string.add_delete_category_title)) },
            text = {
                val isUncategorized = category.id == AppRepository.UNCATEGORIZED_ID
                val suffix = when {
                    linkedCount == 0 -> stringResource(R.string.add_delete_category_none)
                    isUncategorized && linkedCount > 0 ->
                        pluralStringResource(R.plurals.add_delete_category_uncategorized, linkedCount, linkedCount)
                    isUncategorized ->
                        stringResource(R.string.add_delete_category_uncategorized_fallback)
                    linkedCount > 0 ->
                        pluralStringResource(R.plurals.add_delete_category_linked, linkedCount, linkedCount)
                    else -> stringResource(R.string.add_delete_category_fallback)
                }
                AppDialogBodyText(stringResource(R.string.add_delete_category_body, category.name, suffix))
            },
            confirmLabel = stringResource(R.string.action_delete),
            onConfirm = {
                viewModel.deleteCategory(category)
                categoryToDelete = null
            },
        )
    }
}

@Composable
private fun CategoryListItem(
    category: Category,
    typeLabel: String,
    canMoveUp: Boolean,
    canMoveDown: Boolean,
    onEdit: () -> Unit,
    onDelete: () -> Unit,
    onMoveUp: () -> Unit,
    onMoveDown: () -> Unit,
    modifier: Modifier = Modifier
) {
    val haptics = rememberAppHaptics()
    val categoryColor = colorIntToCompose(category.colorInt)
    
    Box(
        modifier = modifier
            .fillMaxWidth()
            .appGlassCard(RoundedCornerShape(AppRadius.card))
            .smoothClickable {
                haptics.light()
                onEdit()
            }
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = AppSpacing.md, end = AppSpacing.xs, top = AppSpacing.sm, bottom = AppSpacing.xxs),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(end = AppSpacing.sm),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(AppSpacing.sm),
            ) {
                Box(
                    modifier = Modifier
                        .size(40.dp)
                        .appGlassCard(CircleShape),
                    contentAlignment = Alignment.Center
                ) {
                    Box(
                        modifier = Modifier
                            .size(30.dp)
                            .clip(CircleShape)
                            .background(categoryColor),
                        contentAlignment = Alignment.Center
                    ) {
                        Icon(
                            imageVector = iconForCategory(category.iconName, category.name),
                            contentDescription = null,
                            tint = iconTintOnCategoryFill(categoryColor),
                            modifier = Modifier.size(18.dp)
                        )
                    }
                }

                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = category.name,
                        style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                        color = MaterialTheme.colorScheme.onSurface,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        text = typeLabel,
                        style = MaterialTheme.typography.labelSmall,
                        color = readableSecondaryColor()
                    )
                }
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
                    tint = if (canMoveUp) MaterialTheme.colorScheme.onSurface else navigationInactiveColor(),
                )
                AppIconButton(
                    onClick = onMoveDown,
                    enabled = canMoveDown,
                    icon = Icons.Rounded.KeyboardArrowDown,
                    contentDescription = "${stringResource(R.string.category_move_down)}: ${category.name}",
                    tint = if (canMoveDown) MaterialTheme.colorScheme.onSurface else navigationInactiveColor(),
                )
                AppIconButton(
                    onClick = onEdit,
                    icon = Icons.Rounded.Edit,
                    contentDescription = "${stringResource(R.string.category_edit)}: ${category.name}",
                    tint = MaterialTheme.colorScheme.primary,
                )
                AppIconButton(
                    onClick = onDelete,
                    icon = Icons.Rounded.DeleteOutline,
                    contentDescription = "${stringResource(R.string.action_delete)}: ${category.name}",
                    tint = financeExpenseTextColor(),
                )
            }
        }
    }
}
