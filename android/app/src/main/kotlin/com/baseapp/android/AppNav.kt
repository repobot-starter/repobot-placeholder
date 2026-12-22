package com.baseapp.android

import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Home
import androidx.compose.material.icons.filled.Person
import com.baseapp.android.view.navigation.AppScreen
import com.baseapp.android.view.projects.ProjectsListView
import com.baseapp.android.view.users.UsersListView

/**
 * Every signed-in screen, one entry each, in drawer order; the first opens after sign-in.
 * `spaceboy add screen <name>` writes view/<name>/<Name>View.kt and its entry here.
 * The kernel's shell (view/navigation/KernelShellView.kt) renders them, with account
 * settings last. Signed out, the starter's SignInView shows. Replace these entries freely.
 */
object AppNav {
    val screens: List<AppScreen> = listOf(
        AppScreen(id = "/projects", title = "Projects", icon = Icons.Filled.Home, hotkey = "p") { ProjectsListView() },
        AppScreen(id = "/users", title = "Users", icon = Icons.Filled.Person, hotkey = "u") { UsersListView() },
    )
}
