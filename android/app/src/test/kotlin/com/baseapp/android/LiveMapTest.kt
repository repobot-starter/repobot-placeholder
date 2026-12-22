package com.baseapp.android

import com.baseapp.android.live.LiveMapBounds
import com.baseapp.android.live.LiveMapChange
import com.baseapp.android.live.LiveMapMarker
import com.baseapp.android.live.LiveMapRule
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** LiveMap's view rule: the same cases as web's tests/Live/LiveMap.test.tsx and iOS's LiveMapTests.swift. */
class LiveMapTest {
    private val shop = LiveMapMarker("shop", 37.7895, -122.3992)
    private val home = LiveMapMarker("home", 37.7656, -122.4214)
    private val view = LiveMapBounds(south = 37.76, west = -122.43, north = 37.8, east = -122.39)

    @Test
    fun fitsEveryMarkerTheFirstTime() {
        assertEquals(
            LiveMapChange.Fit(LiveMapRule.padded(LiveMapBounds(south = 37.7656, west = -122.4214, north = 37.7895, east = -122.3992))),
            LiveMapRule.next(listOf(shop, home), current = null),
        )
    }

    @Test
    fun neverRefitsStraightAfterAFit() {
        assertTrue(LiveMapRule.FIT_PADDING / (1 + 2 * LiveMapRule.FIT_PADDING) > LiveMapRule.EDGE_MARGIN * 1.5)
        val courier = LiveMapMarker("courier", 37.78, -122.41)
        for (markers in listOf(listOf(shop, home), listOf(shop, home, courier), listOf(shop, home.copy(lat = shop.lat)))) {
            val fit = LiveMapRule.next(markers, null) as LiveMapChange.Fit
            for (marker in markers) assertTrue(marker.name, LiveMapRule.inside(fit.bounds, marker.lat, marker.lng))
            assertNull(LiveMapRule.next(markers, fit.bounds))
        }
    }

    @Test
    fun leavesTheViewAloneUntilAKeptMarkerLeavesIt() {
        val wide = LiveMapBounds(south = 37.7, west = -122.5, north = 37.85, east = -122.3)
        val courier = LiveMapMarker("courier", 37.78, -122.41)
        assertNull(LiveMapRule.next(listOf(shop, home, courier), wide))
        val far = courier.copy(lat = 34.15, lng = -118.14)
        assertTrue(LiveMapRule.next(listOf(shop, home, far), view) is LiveMapChange.Fit)
        assertNull(LiveMapRule.next(listOf(shop, home, far), view, fit = listOf("shop", "home")))
    }

    @Test
    fun centresAFollowedMarkerAndFitsUntilItExists() {
        val courier = LiveMapMarker("courier", 37.78, -122.41)
        assertEquals(LiveMapChange.Center(37.78, -122.41), LiveMapRule.next(listOf(shop, courier), view, follow = "courier"))
        assertTrue(LiveMapRule.next(listOf(shop), null, follow = "courier") is LiveMapChange.Fit)
        assertNull(LiveMapRule.next(emptyList(), null))
    }

    @Test
    fun edgeMarginCountsAsOutside() {
        assertFalse(LiveMapRule.inside(view, 37.799, -122.41))
        assertTrue(LiveMapRule.inside(view, 37.78, -122.41))
    }

    private val route = listOf(37.789517 to -122.399233, 37.77755 to -122.4103, 37.765583 to -122.421367)

    /**
     * The camera after LiveMap's rule for the pushes a live.query delivers (first none,
     * then the delivery, then each push), and where the courier and shop land in a
     * 1080 x 800 px frame. A fit shows exactly its (padded) bounds: the worst case, since the map only adds room.
     */
    private fun simulate(follow: String? = null): Pair<List<Pair<Double, Double>>, List<Pair<Double, Double>>> {
        var visible: LiveMapBounds? = null
        var chosen = false
        val courier = mutableListOf<Pair<Double, Double>>()
        val shopAt = mutableListOf<Pair<Double, Double>>()
        fun project(marker: LiveMapMarker, view: LiveMapBounds) =
            (marker.lng - view.west) / (view.east - view.west) * 1080 to (view.north - marker.lat) / (view.north - view.south) * 800
        val batches = listOf(emptyList(), listOf(shop, home)) +
            route.map { (lat, lng) -> listOf(shop, home, LiveMapMarker("courier", lat, lng)) }
        for (markers in batches) {
            when (val change = LiveMapRule.next(markers, if (chosen) visible else null, follow)) {
                is LiveMapChange.Fit -> {
                    visible = change.bounds // already padded; the real map only adds room
                    chosen = true
                }
                is LiveMapChange.Center -> visible!!.let { v ->
                    val lat = (v.north - v.south) / 2
                    val lng = (v.east - v.west) / 2
                    visible = LiveMapBounds(change.lat - lat, change.lng - lng, change.lat + lat, change.lng + lng)
                }
                null -> Unit
            }
            val view = visible ?: continue
            val car = markers.firstOrNull { it.name == "courier" } ?: continue
            courier += project(car, view)
            shopAt += project(shop, view)
        }
        return courier to shopAt
    }

    @Test
    fun byDefaultTheCourierMovesOnScreenAndShopStaysInView() {
        val (courier, shopAt) = simulate()
        assertEquals(3, courier.size)
        val moved = Math.hypot(courier[2].first - courier[0].first, courier[2].second - courier[0].second)
        assertTrue("the courier marker moves on screen ($moved px)", moved > 8)
        assertTrue("south: down the screen", courier[2].second > courier[0].second)
        assertTrue("west: to the left", courier[2].first < courier[0].first)
        for ((x, y) in shopAt + courier) assertTrue("($x, $y) in frame", x in 0.0..1080.0 && y in 0.0..800.0)
        assertEquals("no pan: shop stays put", 1, shopAt.toSet().size)
    }

    @Test
    fun followKeepsTheCourierStillForNavigation() {
        val (courier, _) = simulate(follow = "courier")
        assertEquals(3, courier.size)
        assertTrue(Math.hypot(courier[2].first - courier[0].first, courier[2].second - courier[0].second) < 1)
    }
}
