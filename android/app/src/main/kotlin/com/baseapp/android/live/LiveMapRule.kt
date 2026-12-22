package com.baseapp.android.live

import androidx.compose.ui.graphics.Color

// LiveMap's marker and view rule, without the map: the composable is in
// src/map/kotlin/.../live/LiveMap.kt, compiled in only when the app calls
// LiveMap (app/build.gradle.kts, mapEnabled), so osmdroid costs nothing
// to an app without a map.

/**
 * One marker on a [LiveMap]. [name] is its stable id, used as is: the
 * marker's `testTag` (and resource id, so UiAutomator finds
 * `res="courier"`) and what `follow` and `fit` name. Unique within one map.
 */
data class LiveMapMarker(
    val name: String,
    val lat: Double,
    val lng: Double,
    /** Read by TalkBack (the marker's contentDescription); defaults to [name]. */
    val label: String? = null,
    val color: Color? = null,
)

data class LiveMapBounds(val south: Double, val west: Double, val north: Double, val east: Double)

sealed interface LiveMapChange {
    data class Center(val lat: Double, val lng: Double) : LiveMapChange

    data class Fit(val bounds: LiveMapBounds) : LiveMapChange
}

/** The view rule, the same on web (`liveMapRule.ts`) and iPhone (`LiveMap.swift`). */
object LiveMapRule {
    /** The share of the view kept clear at each edge before the camera moves. */
    const val EDGE_MARGIN = 0.1

    /**
     * A fit pads the markers' bounds by this share of their span on every side, so
     * after a fit each marker sits at least 0.25 / 1.5 = 17% from an edge, well
     * inside [EDGE_MARGIN]: the next update never refits. The map only adds room.
     */
    const val FIT_PADDING = 0.25

    fun next(
        markers: List<LiveMapMarker>,
        current: LiveMapBounds?,
        follow: String? = null,
        fit: List<String>? = null,
    ): LiveMapChange? {
        markers.firstOrNull { it.name == follow }?.let { return LiveMapChange.Center(it.lat, it.lng) }
        val kept = if (fit == null) markers else markers.filter { it.name in fit }
        val bounds = boundsOf(kept) ?: return null
        if (current != null && kept.all { inside(current, it.lat, it.lng) }) return null
        return LiveMapChange.Fit(padded(bounds))
    }

    fun padded(bounds: LiveMapBounds): LiveMapBounds {
        val lat = (bounds.north - bounds.south) * FIT_PADDING
        val lng = (bounds.east - bounds.west) * FIT_PADDING
        return LiveMapBounds(bounds.south - lat, bounds.west - lng, bounds.north + lat, bounds.east + lng)
    }

    fun boundsOf(markers: List<LiveMapMarker>): LiveMapBounds? {
        if (markers.isEmpty()) return null
        return LiveMapBounds(
            south = markers.minOf { it.lat },
            west = markers.minOf { it.lng },
            north = markers.maxOf { it.lat },
            east = markers.maxOf { it.lng },
        )
    }

    fun inside(view: LiveMapBounds, lat: Double, lng: Double): Boolean {
        val latPad = (view.north - view.south) * EDGE_MARGIN
        val lngPad = (view.east - view.west) * EDGE_MARGIN
        return lat >= view.south + latPad && lat <= view.north - latPad && lng >= view.west + lngPad && lng <= view.east - lngPad
    }
}
