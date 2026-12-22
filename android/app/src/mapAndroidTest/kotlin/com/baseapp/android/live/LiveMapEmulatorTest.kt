package com.baseapp.android.live

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onRoot
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

/**
 * LiveMap on a real device (docs/live.md "A live map"): the documented delivery
 * map, with no follow. It mounts empty (live.query has not answered), then gets
 * the delivery with the courier north-east of shop, then four courier positions
 * moving south-west. After the fit every marker must sit clear of the edge
 * margin (or the next update refits and pins the courier to the same spot); at
 * every push the courier must move on screen and shop must stay put.
 * Run: cd android && ./gradlew -Pspaceboy.map=true :app:connectedSandboxDebugAndroidTest
 */
class LiveMapEmulatorTest {
    @get:Rule val rule = createComposeRule()

    private val shop = LiveMapMarker("shop", 37.7895, -122.3992)
    private val home = LiveMapMarker("home", 37.7656, -122.4214)

    /** k = 0 at shop, growing north-east away from drop-off. */
    private fun courierAt(k: Double) =
        LiveMapMarker("courier", shop.lat + (shop.lat - home.lat) * k, shop.lng + (shop.lng - home.lng) * k)

    @Test
    fun theCourierMovesAcrossTheMapWhileShopStaysPut() {
        var markers by mutableStateOf(listOf<LiveMapMarker?>())
        rule.setContent { LiveMap(markers, Modifier.fillMaxSize()) }
        settle()
        rule.runOnIdle { markers = listOf(shop, home, courierAt(0.9)) }
        settle()
        val frame = rule.onRoot().fetchSemanticsNode().boundsInWindow
        for (tag in listOf("shop", "home", "courier")) {
            val c = bounds(tag).center
            val clear = (c.x - frame.left) / frame.width in 0.1..0.9 && (c.y - frame.top) / frame.height in 0.1..0.9
            assertTrue("$tag at $c is clear of the 10% edge margin of $frame after the fit", clear)
        }
        val shopAt = bounds("shop")
        val courier = mutableListOf(bounds("courier"))
        println("LIVE_MAP_BOUNDS fit courier=${courier.last()} shop=$shopAt frame=$frame")
        for (k in listOf(0.7, 0.5, 0.3, 0.1)) {
            rule.runOnIdle { markers = listOf(shop, home, courierAt(k)) }
            settle()
            courier += bounds("courier")
            println("LIVE_MAP_BOUNDS push=${courier.size - 1} courier=${courier.last()} shop=${bounds("shop")}")
            assertEquals("shop stays put (no refit, no pan)", shopAt, bounds("shop"))
        }
        for ((before, after) in courier.zipWithNext()) {
            val dx = after.center.x - before.center.x
            val dy = after.center.y - before.center.y
            assertTrue("courier moved ${Math.hypot(dx.toDouble(), dy.toDouble())} px", Math.hypot(dx.toDouble(), dy.toDouble()) >= 8)
            assertTrue("south-west: down and to the left ($dx, $dy)", dx < 0 && dy > 0)
        }
    }

    private fun settle() {
        rule.waitForIdle()
        Thread.sleep(1500) // osmdroid's own camera animation is not on the Compose clock
        rule.waitForIdle()
    }

    private fun bounds(tag: String): Rect = rule.onNodeWithTag(tag, useUnmergedTree = true).fetchSemanticsNode().boundsInWindow
}
