package com.aus.ausgegeben.ui

import androidx.activity.compose.BackHandler
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextObfuscationMode
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusDirection
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.aus.ausgegeben.R
import com.aus.ausgegeben.ui.components.AppBrandIcon
import com.aus.ausgegeben.ui.components.AppButton
import com.aus.ausgegeben.ui.components.AppIconButton
import com.aus.ausgegeben.ui.components.AppTextButton
import com.aus.ausgegeben.ui.components.rememberSyncedTextField
import com.aus.ausgegeben.ui.theme.AppRadius
import com.aus.ausgegeben.ui.theme.AppSpacing
import com.aus.ausgegeben.ui.theme.appDividerColor
import com.aus.ausgegeben.ui.theme.appTextFieldColors
import com.aus.ausgegeben.ui.theme.financeExpenseTextColor

@Composable
fun AuthScreen(
    viewModel: AuthViewModel,
    onAuthenticated: () -> Unit,
    onDismiss: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    val uiState by viewModel.uiState.collectAsStateWithLifecycle()
    val colors = MaterialTheme.colorScheme
    val focusManager = LocalFocusManager.current

    BackHandler(enabled = onDismiss != null) {
        onDismiss?.invoke()
    }

    Box(
        modifier = modifier
            .fillMaxSize()
            .background(colors.background)
    ) {
        Scaffold(
            containerColor = Color.Transparent,
            contentColor = colors.onBackground,
            topBar = {
                AuthTopBar(onDismiss = onDismiss)
            }
        ) { innerPadding ->
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(innerPadding)
                    .consumeWindowInsets(innerPadding)
                    .imePadding()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 24.dp, vertical = 16.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Center
            ) {
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.Center
                ) {
                    AppBrandIcon(size = 64)
                    
                    Spacer(modifier = Modifier.height(AppSpacing.sm))
                    
                    Text(
                        text = stringResource(R.string.app_name),
                        style = MaterialTheme.typography.headlineLarge,
                        color = colors.onBackground,
                    )
                    
                    Text(
                        text = stringResource(R.string.app_tagline),
                        style = MaterialTheme.typography.bodyMedium,
                        color = colors.onSurfaceVariant,
                        modifier = Modifier.padding(top = 4.dp)
                    )
                }

                Spacer(modifier = Modifier.height(AppSpacing.lg))

                Box(
                    modifier = Modifier
                        .widthIn(max = 520.dp)
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(AppRadius.card))
                        .background(colors.surface)
                        .border(
                            width = 1.dp,
                            color = appDividerColor(),
                            shape = RoundedCornerShape(AppRadius.card)
                        )
                        .padding(AppSpacing.md)
                ) {
                    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
                        // Dynamic Tab Selector
                        AuthTabSelector(
                            selectedTab = uiState.selectedTab,
                            onTabSelected = viewModel::onTabSelected,
                            enabled = !uiState.isLoading,
                        )

                        Spacer(modifier = Modifier.height(8.dp))

                        AuthTextField(
                            value = uiState.email,
                            onValueChange = viewModel::onEmailChange,
                            label = stringResource(R.string.auth_email_label),
                            icon = Icons.Rounded.Mail,
                            keyboardOptions = KeyboardOptions(
                                keyboardType = KeyboardType.Email,
                                imeAction = ImeAction.Next,
                            ),
                            onImeAction = { focusManager.moveFocus(FocusDirection.Down) },
                        )

                        AuthTextField(
                            value = uiState.password,
                            onValueChange = viewModel::onPasswordChange,
                            label = stringResource(R.string.auth_password_label),
                            icon = Icons.Rounded.Lock,
                            isPassword = true,
                            passwordVisible = uiState.passwordVisible,
                            onToggleVisibility = viewModel::onTogglePasswordVisibility,
                            keyboardOptions = KeyboardOptions(
                                keyboardType = KeyboardType.Password,
                                imeAction = if (uiState.selectedTab == AuthTab.SIGN_UP) ImeAction.Next else ImeAction.Done,
                            ),
                            onImeAction = {
                                if (uiState.selectedTab == AuthTab.SIGN_UP) {
                                    focusManager.moveFocus(FocusDirection.Down)
                                } else {
                                    focusManager.clearFocus()
                                    if (!uiState.isLoading) viewModel.submit(onAuthenticated)
                                }
                            },
                        )

                        if (uiState.selectedTab == AuthTab.SIGN_UP) {
                            AuthTextField(
                                value = uiState.confirmPassword,
                                onValueChange = viewModel::onConfirmPasswordChange,
                                label = stringResource(R.string.auth_confirm_password_label),
                                icon = Icons.Rounded.VerifiedUser,
                                isPassword = true,
                                passwordVisible = uiState.passwordVisible,
                                onToggleVisibility = viewModel::onTogglePasswordVisibility,
                                keyboardOptions = KeyboardOptions(
                                    keyboardType = KeyboardType.Password,
                                    imeAction = ImeAction.Done,
                                ),
                                onImeAction = {
                                    focusManager.clearFocus()
                                    if (!uiState.isLoading) viewModel.submit(onAuthenticated)
                                },
                            )
                        }

                        if (uiState.errorMessage != null) {
                            Text(
                                text = uiState.errorMessage!!,
                                style = MaterialTheme.typography.bodySmall,
                                color = financeExpenseTextColor(),
                                textAlign = TextAlign.Center,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .semantics { liveRegion = LiveRegionMode.Assertive }
                            )
                        }

                        if (uiState.infoMessage != null) {
                            Text(
                                text = uiState.infoMessage!!,
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.primary,
                                textAlign = TextAlign.Center,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .semantics { liveRegion = LiveRegionMode.Polite }
                            )
                        }

                        AppButton(
                            onClick = { viewModel.submit(onAuthenticated) },
                            enabled = !uiState.isLoading,
                            modifier = Modifier.fillMaxWidth(),
                            containerColor = colors.primary,
                            contentColor = colors.onPrimary,
                        ) {
                            if (uiState.isLoading) {
                                CircularProgressIndicator(
                                    modifier = Modifier
                                        .size(20.dp)
                                        .semantics {
                                            contentDescription = uiState.loadingMessage.orEmpty()
                                        },
                                    color = colors.onPrimary,
                                    strokeWidth = 2.dp,
                                )
                            } else {
                                Text(
                                    text = if (uiState.selectedTab == AuthTab.SIGN_IN)
                                        stringResource(R.string.auth_sign_in)
                                    else stringResource(R.string.auth_create_account),
                                    style = MaterialTheme.typography.labelLarge,
                                )
                            }
                        }

                        if (uiState.selectedTab == AuthTab.SIGN_IN) {
                            AppTextButton(
                                onClick = viewModel::sendPasswordReset,
                                text = stringResource(R.string.auth_forgot_password),
                                modifier = Modifier.align(Alignment.CenterHorizontally),
                                enabled = !uiState.isLoading,
                                contentColor = colors.onSurfaceVariant,
                            )
                        }
                    }
                }

                Spacer(modifier = Modifier.height(32.dp))

                // Data lives in the user's private Firestore space; Firestore's offline
                // cache keeps the app usable without a connection once signed in.
                Text(
                    text = stringResource(R.string.auth_offline_hint),
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.onSurfaceVariant,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.fillMaxWidth()
                )
            }
        }
    }
}

@Composable
private fun AuthTopBar(onDismiss: (() -> Unit)?) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .statusBarsPadding()
            .padding(horizontal = 8.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        if (onDismiss != null) {
            AppIconButton(
                onClick = onDismiss,
                icon = Icons.AutoMirrored.Rounded.ArrowBack,
                contentDescription = stringResource(R.string.auth_content_desc_back),
                tint = MaterialTheme.colorScheme.onSurface
            )
        }
    }
}

@Composable
private fun AuthTabSelector(
    selectedTab: AuthTab,
    onTabSelected: (AuthTab) -> Unit,
    enabled: Boolean,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .selectableGroup()
            .clip(RoundedCornerShape(AppRadius.interactive))
            .background(MaterialTheme.colorScheme.onSurface.copy(alpha = 0.05f))
            .padding(4.dp)
    ) {
        AuthTabItem(
            label = stringResource(R.string.auth_tab_sign_in),
            isSelected = selectedTab == AuthTab.SIGN_IN,
            enabled = enabled,
            modifier = Modifier.weight(1f),
            onClick = { onTabSelected(AuthTab.SIGN_IN) }
        )
        AuthTabItem(
            label = stringResource(R.string.auth_tab_sign_up),
            isSelected = selectedTab == AuthTab.SIGN_UP,
            enabled = enabled,
            modifier = Modifier.weight(1f),
            onClick = { onTabSelected(AuthTab.SIGN_UP) }
        )
    }
}

@Composable
private fun AuthTabItem(
    label: String,
    isSelected: Boolean,
    enabled: Boolean,
    modifier: Modifier,
    onClick: () -> Unit
) {
    val background by animateColorAsState(
        targetValue = if (isSelected) MaterialTheme.colorScheme.surface else Color.Transparent,
        animationSpec = tween(250),
        label = "tabBg"
    )

    Box(
        modifier = modifier
            .heightIn(min = 48.dp)
            .clip(RoundedCornerShape(10.dp))
            .background(background)
            .selectable(selected = isSelected, enabled = enabled, role = Role.Tab, onClick = onClick)
            .padding(horizontal = AppSpacing.xs, vertical = AppSpacing.xs),
        contentAlignment = Alignment.Center
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelLarge.copy(
                fontWeight = if (isSelected) FontWeight.Bold else FontWeight.Medium,
                color = if (isSelected) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant,
            ),
            textAlign = TextAlign.Center,
        )
    }
}

@Composable
private fun AuthTextField(
    value: String,
    onValueChange: (String) -> Unit,
    label: String,
    icon: ImageVector,
    isPassword: Boolean = false,
    passwordVisible: Boolean = false,
    onToggleVisibility: (() -> Unit)? = null,
    keyboardOptions: KeyboardOptions = KeyboardOptions.Default,
    // Runs for whichever IME action keyboardOptions asks for (Next, Done, ...).
    onImeAction: () -> Unit = {},
) {
    val labelContent: @Composable () -> Unit = { Text(label, style = MaterialTheme.typography.bodyMedium) }
    val leadingIcon: @Composable () -> Unit = { Icon(icon, null, modifier = Modifier.size(20.dp)) }
    if (!isPassword) {
        OutlinedTextField(
            value = value,
            onValueChange = onValueChange,
            modifier = Modifier.fillMaxWidth(),
            label = labelContent,
            leadingIcon = leadingIcon,
            singleLine = true,
            keyboardOptions = keyboardOptions,
            keyboardActions = KeyboardActions(
                onDone = { onImeAction() },
                onGo = { onImeAction() },
                onNext = { onImeAction() },
                onSearch = { onImeAction() },
                onSend = { onImeAction() },
            ),
            shape = RoundedCornerShape(AppRadius.interactive),
            colors = appTextFieldColors(),
        )
        return
    }
    val field = rememberSyncedTextField(value, onValueChange)
    OutlinedSecureTextField(
        state = field.state,
        inputTransformation = field.inputTransformation,
        modifier = Modifier.fillMaxWidth(),
        label = { labelContent() },
        leadingIcon = leadingIcon,
        trailingIcon = {
            IconButton(onClick = onToggleVisibility!!) {
                Icon(
                    if (passwordVisible) Icons.Rounded.VisibilityOff else Icons.Rounded.Visibility,
                    contentDescription = stringResource(
                        if (passwordVisible) R.string.auth_hide_password else R.string.auth_show_password
                    ),
                    modifier = Modifier.size(20.dp)
                )
            }
        },
        // Hidden, not System: the old PasswordVisualTransformation never revealed the last
        // typed character, and this keeps it that way.
        textObfuscationMode = if (passwordVisible) TextObfuscationMode.Visible else TextObfuscationMode.Hidden,
        keyboardOptions = keyboardOptions,
        onKeyboardAction = { onImeAction() },
        shape = RoundedCornerShape(AppRadius.interactive),
        colors = appTextFieldColors(),
    )
}
