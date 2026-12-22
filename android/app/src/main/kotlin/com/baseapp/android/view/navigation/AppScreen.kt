package com.baseapp.android.view.navigation

import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.vector.ImageVector
import com.baseapp.android.components.shell.ShellNavItem

/**
 * One signed-in screen: its row in the shell's drawer and the content it
 * shows. The app lists its screens in AppNav.kt (com.baseapp.android,
 * `spaceboy add screen`); KernelShellView renders them. Kernel-owned
 * (docs/shell.md).
 */
class AppScreen(
    /** Stable id; screens use their web path ("/runs") so the IA stays mirrored across platforms. */
    val id: String,
    val title: String,
    val icon: ImageVector? = null,
    /** Single character; bound to the platform's nav chord on hardware keyboards. */
    val hotkey: String? = null,
    val content: @Composable () -> Unit,
) {
    val navItem: ShellNavItem
        get() = ShellNavItem(id = id, label = title, hotkey = hotkey)
}
