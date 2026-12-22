package com.baseapp.android.view.navigation

import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Settings
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import com.baseapp.android.AppNav
import com.baseapp.android.components.appConfig
import com.baseapp.android.components.components
import com.baseapp.android.components.shell.ShellNavItem
import com.baseapp.android.components.shell.ShellNavSection
import com.baseapp.android.components.storage.StorageUploadClient
import com.baseapp.android.components.store
import com.baseapp.android.view.settings.SettingsView
import kotlinx.coroutines.launch

private const val SETTINGS_ID = "/settings"

/** The workspace (the app's screens, AppNav.kt) and account sections; the iOS twin is KernelShellView.sections. */
internal fun kernelNavSections(screens: List<AppScreen> = AppNav.screens): List<ShellNavSection> = listOf(
    ShellNavSection(id = "workspace", items = screens.map { it.navItem }),
    ShellNavSection(
        id = "account",
        items = listOf(
            ShellNavItem(id = SETTINGS_ID, label = "Settings", hotkey = "s"),
        ),
    ),
)

/** The screen for a drawer id; an unknown id shows the first screen. */
internal fun screenFor(itemId: String, screens: List<AppScreen> = AppNav.screens): AppScreen? =
    screens.firstOrNull { it.id == itemId } ?: screens.firstOrNull()

/**
 * The signed-in shell: the app's screens (AppNav.kt) and the kernel's account
 * settings, in the generic NavigationShellView. Kernel-owned: add screens in
 * AppNav.kt (`spaceboy add screen`), never here; the shell chrome is
 * NavigationShellView (docs/shell.md).
 */
@Composable
fun KernelShellView() {
    val scope = rememberCoroutineScope()
    val sessionState by store.sessionStore.state.collectAsState()
    var selectedItemId by remember { mutableStateOf(AppNav.screens.firstOrNull()?.id ?: SETTINGS_ID) }

    NavigationShellView(
        title = appConfig.appName,
        sections = kernelNavSections(),
        selectedItemId = selectedItemId,
        onSelect = { selectedItemId = it },
        profile = sessionState.hydratedUser?.let { user ->
            ShellProfile(
                label = user.displayName,
                sublabel = user.email,
                avatarUrl = kernelAvatarUrl(user.avatarUploadId),
                items = listOf(
                    ShellProfileMenuItem(
                        id = SETTINGS_ID,
                        label = "Account settings",
                        icon = Icons.Filled.Settings,
                        action = { selectedItemId = SETTINGS_ID },
                    ),
                ),
                onSignOut = { scope.launch { components.auth.signOut() } },
            )
        },
        iconForItemId = AppNav.screens.mapNotNull { screen -> screen.icon?.let { screen.id to it } }.toMap() +
            (SETTINGS_ID to Icons.Filled.Settings),
    ) { itemId ->
        val screen = if (itemId == SETTINGS_ID) null else screenFor(itemId)
        if (screen != null) screen.content() else SettingsView()
    }
}

/**
 * PUBLIC avatar uploads serve from the storage kernel's stable file URL (web
 * twin: AppLayout's avatarUrl via buildPublicFileUrl; iOS twin:
 * KernelShellView.avatarURL).
 */
fun kernelAvatarUrl(avatarUploadId: String?): String? {
    if (avatarUploadId == null) {
        return null
    }
    val endpoint = StorageUploadClient.endpoint(appConfig.graphqlUrl) ?: return null
    return StorageUploadClient.publicFileUrl(endpoint, avatarUploadId)
}
