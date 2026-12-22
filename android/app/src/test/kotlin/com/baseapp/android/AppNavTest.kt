package com.baseapp.android

import androidx.compose.material3.Text
import com.baseapp.android.view.navigation.AppScreen
import com.baseapp.android.view.navigation.kernelNavSections
import com.baseapp.android.view.navigation.screenFor
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * The screen registry (AppNav.kt) and how the kernel shell reads it
 * (iOS: AppNavTests.swift).
 */
class AppNavTest {
    private val screens = listOf(
        AppScreen(id = "/runs", title = "Runs", hotkey = "r") { Text("Runs") },
        AppScreen(id = "/club", title = "Club") { Text("Club") },
    )

    @Test
    fun theAppsScreensComeFirstAndSettingsLast() {
        val sections = kernelNavSections(screens)
        assertEquals(listOf("workspace", "account"), sections.map { it.id })
        assertEquals(listOf("/runs", "/club"), sections[0].items.map { it.id })
        assertEquals("Runs", sections[0].items[0].label)
        assertEquals("r", sections[0].items[0].hotkey)
        assertEquals(listOf("/settings"), sections[1].items.map { it.id })
    }

    @Test
    fun anUnknownIdShowsTheFirstScreen() {
        assertEquals("/club", screenFor("/club", screens)?.id)
        assertEquals("/runs", screenFor("/gone", screens)?.id)
        assertNull(screenFor("/runs", emptyList()))
    }

    @Test
    fun theRegistryIdsAreUniqueAndNotSettings() {
        val ids = AppNav.screens.map { it.id }
        assertEquals("two AppNav entries share an id", ids.size, ids.toSet().size)
        assertFalse("/settings is the kernel's account settings", "/settings" in ids)
    }
}
