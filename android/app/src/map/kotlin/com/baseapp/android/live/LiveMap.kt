package com.baseapp.android.live

import android.content.Context
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import com.baseapp.android.components.api
import com.baseapp.android.components.appConfig
import kotlinx.serialization.Serializable
import org.osmdroid.config.Configuration
import org.osmdroid.events.MapListener
import org.osmdroid.events.ScrollEvent
import org.osmdroid.events.ZoomEvent
import org.osmdroid.tileprovider.tilesource.OnlineTileSourceBase
import org.osmdroid.util.MapTileIndex
import org.osmdroid.views.overlay.CopyrightOverlay
import java.net.URI
import org.osmdroid.util.BoundingBox
import org.osmdroid.util.GeoPoint
import org.osmdroid.views.MapView

/**
 * A map of named markers that keeps the live ones in view (docs/live.md,
 * "A live map"). Feed it from `live.query` and a moving marker moves across
 * the map:
 *
 *     LaunchedEffect(id) { live.query<Delivery>("/api/deliveries/$id", on = "deliveries", ids = listOf(id)).collect { delivery = it } }
 *     LiveMap(markers = listOf(
 *         delivery?.let { LiveMapMarker("shop", it.shop.lat, it.shop.lng, color = Color(0xFF16A34A)) },
 *         delivery?.let { LiveMapMarker("home", it.home.lat, it.home.lng, color = Color(0xFFDC2626)) },
 *         delivery?.courier?.let { LiveMapMarker("courier", it.lat, it.lng) },
 *     ))
 *
 * The markers in [fit] (default: all) stay in view: the camera fits them
 * once, then moves only when one nears an edge, so the courier moves on
 * screen. [follow] is for navigation screens only: it keeps one marker
 * centred, so the map moves under it and the marker stays still.
 *
 * Tiles and their attribution come from the app's `GET /api/_live/map`
 * (MAP_TILES) at run time; OpenStreetMap when it cannot say. This file and
 * osmdroid are compiled in only when the app's code uses `LiveMap`
 * (app/build.gradle.kts, mapEnabled); the marker and the view rule are in
 * main's live/LiveMapRule.kt.
 */
@OptIn(ExperimentalComposeUiApi::class)
@Composable
fun LiveMap(
    markers: List<LiveMapMarker?>,
    modifier: Modifier = Modifier,
    fit: List<String>? = null,
    follow: String? = null,
) {
    val context = LocalContext.current
    val shown = markers.filterNotNull()
    val mapView = remember { newMapView(context) }
    val tiles by produceState<MapTiles?>(null) { value = loadMapTiles() }
    var laidOut by remember { mutableStateOf(false) }
    var moved by remember { mutableIntStateOf(0) } // bumps on scroll and zoom, so the markers follow the map
    // Until a view has been chosen for real markers, every update fits:
    // live.query's markers arrive after the map is laid out.
    var chosen by remember { mutableStateOf(false) }

    DisposableEffect(mapView) {
        val listener =
            object : MapListener {
                override fun onScroll(event: ScrollEvent?): Boolean = true.also { moved++ }

                override fun onZoom(event: ZoomEvent?): Boolean = true.also { moved++ }
            }
        mapView.addMapListener(listener)
        mapView.addOnFirstLayoutListener { _, _, _, _, _ -> laidOut = true }
        mapView.onResume()
        onDispose {
            mapView.removeMapListener(listener)
            mapView.onPause()
            mapView.onDetach()
        }
    }

    LaunchedEffect(tiles) {
        tiles?.let { mapView.setTileSource(TemplateTileSource(it)) }
    }

    LaunchedEffect(shown, follow, fit, laidOut) {
        if (!laidOut) return@LaunchedEffect
        val first = !chosen
        val current = if (first) null else mapView.boundingBox.let { LiveMapBounds(it.latSouth, it.lonWest, it.latNorth, it.lonEast) }
        LiveMapRule.next(shown, current, follow, fit)?.let {
            apply(mapView, it, animate = !first)
            chosen = true
        }
        moved++
    }

    val radius = with(LocalDensity.current) { 9.dp.roundToPx() }
    val tint = MaterialTheme.colorScheme.primary
    Box(modifier.clipToBounds().semantics { testTagsAsResourceId = true }) {
        AndroidView(factory = { mapView }, modifier = Modifier.fillMaxSize())
        @Suppress("UNUSED_EXPRESSION")
        moved // read, so a scroll or zoom places the markers again
        if (laidOut) {
            for (marker in shown) {
                key(marker.name) {
                    val point = mapView.projection.toPixels(GeoPoint(marker.lat, marker.lng), null)
                    Box(
                        Modifier
                            .offset { IntOffset(point.x - radius, point.y - radius) }
                            .size(18.dp)
                            .testTag(marker.name)
                            .semantics { contentDescription = marker.label ?: "Map marker" }
                            .background(marker.color ?: tint, CircleShape)
                            .border(3.dp, Color.White, CircleShape),
                    )
                }
            }
        }
    }
}

@Serializable
private data class MapTiles(val url: String, val attribution: String, val attributionUrl: String? = null)

private val OPENSTREETMAP =
    MapTiles("https://tile.openstreetmap.org/{z}/{x}/{y}.png", "© OpenStreetMap contributors", "https://www.openstreetmap.org/copyright")

/** The app's tile source (GET /api/_live/map, MAP_TILES); OpenStreetMap when it cannot say. */
private suspend fun loadMapTiles(): MapTiles =
    runCatching { api.get<MapTiles>("/api/_live/map", signedIn = false) }
        .getOrNull()
        ?.takeIf { it.url.startsWith("https://") && listOf("{z}", "{x}", "{y}").all(it.url::contains) }
        ?: OPENSTREETMAP

/** A `{z}/{x}/{y}` template; its attribution is what CopyrightOverlay draws. */
private class TemplateTileSource(private val tiles: MapTiles) :
    OnlineTileSourceBase("LiveMap-" + tiles.url.hashCode().toUInt().toString(16), 0, 19, 256, "", arrayOf(tiles.url), tiles.attribution) {
    override fun getTileURLString(index: Long): String =
        tiles.url
            .replace("{z}", MapTileIndex.getZoom(index).toString())
            .replace("{x}", MapTileIndex.getX(index).toString())
            .replace("{y}", MapTileIndex.getY(index).toString())
}

private fun newMapView(context: Context): MapView {
    Configuration.getInstance().load(context, context.getSharedPreferences("osmdroid", Context.MODE_PRIVATE))
    // Tile servers ask each app to identify itself: the package and the project's own web host.
    val host = runCatching { appConfig.resolvedWebOrigin?.let { URI(it).host } }.getOrNull()
    Configuration.getInstance().userAgentValue = listOfNotNull(context.packageName, host).joinToString(" ")
    return MapView(context).apply {
        setTileSource(TemplateTileSource(OPENSTREETMAP))
        setTilesScaledToDpi(true)
        setMultiTouchControls(true)
        overlays.add(CopyrightOverlay(context))
        controller.setZoom(3.0)
    }
}

private fun apply(mapView: MapView, change: LiveMapChange, animate: Boolean) {
    val center =
        when (change) {
            is LiveMapChange.Center -> GeoPoint(change.lat, change.lng)
            is LiveMapChange.Fit ->
                change.bounds.takeIf { it.north - it.south < 0.002 && it.east - it.west < 0.002 }?.let {
                    GeoPoint((it.north + it.south) / 2, (it.east + it.west) / 2)
                }
        }
    if (center != null) {
        val zoom = if (mapView.zoomLevelDouble < 13.0) 15.0 else mapView.zoomLevelDouble
        if (animate) mapView.controller.animateTo(center, zoom, 600L) else mapView.controller.setCenter(center).also { mapView.controller.setZoom(zoom) }
        return
    }
    val bounds = (change as LiveMapChange.Fit).bounds
    // The rule already padded the bounds (LiveMapRule.FIT_PADDING); plus a 48 dp border, which only adds room.
    mapView.zoomToBoundingBox(
        BoundingBox(bounds.north, bounds.east, bounds.south, bounds.west),
        animate,
        (48 * mapView.resources.displayMetrics.density).toInt(),
    )
}
