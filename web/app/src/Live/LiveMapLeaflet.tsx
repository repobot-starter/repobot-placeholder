import * as L from "leaflet"
import "leaflet/dist/leaflet.css"
import React from "react"
import type { LiveMapMarker } from "./LiveMap"
import * as styles from "./LiveMap.styles.css"
import { interpolate, nextView, type LatLng, type MapBounds } from "./liveMapRule"

/**
 * The Leaflet body of LiveMap, loaded lazily. Use LiveMap, never this or
 * Leaflet directly: LiveMap is the surface the docs and checks rely on.
 */
export default function LiveMapLeaflet({
    markers,
    follow,
    fit,
}: {
    markers: readonly LiveMapMarker[]
    follow?: string
    fit?: readonly string[]
}): React.ReactElement {
    const element = React.useRef<HTMLDivElement>(null)
    const map = React.useRef<L.Map | null>(null)
    const placed = React.useRef(new Map<string, PlacedMarker>())
    // Until a view has been chosen for real markers, every update is the first:
    // markers from live.query arrive after mount, and must still get their fit.
    const chosen = React.useRef(false)
    const latest = React.useRef({ markers, follow, fit })
    latest.current = { markers, follow, fit }

    React.useEffect(() => {
        if (!element.current) return
        const created = L.map(element.current, { zoomControl: true, attributionControl: true }).setView(
            [20, 0],
            2,
        )
        let stopped = false
        void mapTiles().then((tiles) => {
            if (stopped) return
            L.tileLayer(tiles.url, { attribution: attributionHtml(tiles), maxZoom: 19 }).addTo(created)
        })
        map.current = created
        chosen.current = false
        const markersPlaced = placed.current
        for (const marker of latest.current.markers)
            markersPlaced.set(marker.name, addMarker(created, marker))
        // A map laid out after it was made (a tab, a dialog) learns its size, then shows the markers.
        const resize = new ResizeObserver(() => {
            created.invalidateSize()
            moveView(created, latest.current, chosen)
        })
        resize.observe(element.current)
        return () => {
            stopped = true
            resize.disconnect()
            for (const entry of markersPlaced.values()) cancelAnimationFrame(entry.frame)
            markersPlaced.clear()
            created.remove()
            map.current = null
        }
    }, [])

    React.useEffect(() => {
        const current = map.current
        if (!current) return
        const seen = new Set<string>()
        for (const marker of markers) {
            seen.add(marker.name)
            const entry = placed.current.get(marker.name)
            if (entry) updateMarker(entry, marker)
            else placed.current.set(marker.name, addMarker(current, marker))
        }
        for (const [name, entry] of placed.current) {
            if (seen.has(name)) continue
            cancelAnimationFrame(entry.frame)
            entry.marker.remove()
            placed.current.delete(name)
        }
        moveView(current, { markers, follow, fit }, chosen)
    }, [markers, follow, fit])

    return <div ref={element} className={styles.canvas} />
}

interface MapTiles {
    url: string
    attribution: string
    attributionUrl?: string
}

const OPENSTREETMAP: MapTiles = {
    url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
    attribution: "© OpenStreetMap contributors",
    attributionUrl: "https://www.openstreetmap.org/copyright",
}

let tilesRequest: Promise<MapTiles> | undefined

/** The app's tile source (GET /api/_live/map, MAP_TILES), asked once a page; OpenStreetMap when it cannot say. */
function mapTiles(): Promise<MapTiles> {
    tilesRequest ??= fetch("/api/_live/map", { headers: { accept: "application/json" } })
        .then(async (response) => {
            if (!response.ok) return OPENSTREETMAP
            const body = (await response.json()) as Partial<MapTiles>
            return typeof body.url === "string" && typeof body.attribution === "string"
                ? { url: body.url, attribution: body.attribution, attributionUrl: body.attributionUrl }
                : OPENSTREETMAP
        })
        .catch(() => OPENSTREETMAP)
    return tilesRequest
}

function attributionHtml(tiles: MapTiles): string {
    const text = escapeHtml(tiles.attribution)
    return tiles.attributionUrl ? `<a href="${escapeHtml(tiles.attributionUrl)}">${text}</a>` : text
}

function escapeHtml(value: string): string {
    return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
}

interface PlacedMarker {
    marker: L.Marker
    target: LatLng
    tone: string
    frame: number
}

const ANIMATION_MS = 600

const iconFor = (tone: string): L.DivIcon =>
    L.divIcon({
        className: `${styles.marker} ${styles.tone[tone as keyof typeof styles.tone]}`,
        iconSize: [18, 18],
    })

function addMarker(map: L.Map, marker: LiveMapMarker): PlacedMarker {
    const tone = marker.tone ?? "accent"
    const leafletMarker = L.marker([marker.lat, marker.lng], { icon: iconFor(tone), keyboard: false }).addTo(
        map,
    )
    const entry = { marker: leafletMarker, target: { lat: marker.lat, lng: marker.lng }, tone, frame: 0 }
    describe(entry, marker)
    return entry
}

function updateMarker(entry: PlacedMarker, marker: LiveMapMarker): void {
    const tone = marker.tone ?? "accent"
    if (tone !== entry.tone) {
        entry.tone = tone
        entry.marker.setIcon(iconFor(tone)) // a new element: describe() below labels it
    }
    const to = { lat: marker.lat, lng: marker.lng }
    const moved = to.lat !== entry.target.lat || to.lng !== entry.target.lng
    entry.target = to
    describe(entry, marker)
    if (!moved) return
    cancelAnimationFrame(entry.frame)
    const from = entry.marker.getLatLng()
    const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches
    if (reduced) {
        entry.marker.setLatLng([to.lat, to.lng])
        return
    }
    const start = performance.now()
    const step = (now: number): void => {
        const t = (now - start) / ANIMATION_MS
        const at = interpolate({ lat: from.lat, lng: from.lng }, to, t)
        entry.marker.setLatLng([at.lat, at.lng])
        if (t < 1) entry.frame = requestAnimationFrame(step)
    }
    entry.frame = requestAnimationFrame(step)
}

/** The test id is the marker's name; data-lat/lng say where it is going (a check reads them at once). */
function describe(entry: PlacedMarker, marker: LiveMapMarker): void {
    const node = entry.marker.getElement()
    if (!node) return
    node.setAttribute("data-testid", marker.name)
    node.setAttribute("role", "img")
    node.setAttribute("aria-label", marker.label ?? marker.name)
    node.setAttribute("title", marker.label ?? marker.name)
    node.setAttribute("data-lat", String(entry.target.lat))
    node.setAttribute("data-lng", String(entry.target.lng))
}

function moveView(
    map: L.Map,
    state: { markers: readonly LiveMapMarker[]; follow?: string; fit?: readonly string[] },
    chosen: { current: boolean },
): void {
    const size = map.getSize()
    if (size.x === 0 || size.y === 0) return
    const first = !chosen.current
    const change = nextView(state.markers, first ? null : viewOf(map), {
        follow: state.follow,
        fit: state.fit,
    })
    if (!change) return
    chosen.current = true
    if (change.kind === "center") {
        if (map.getZoom() < 13) map.setView([change.at.lat, change.at.lng], 15, { animate: !first })
        else map.panTo([change.at.lat, change.at.lng], { animate: !first })
        return
    }
    const { south, west, north, east } = change.bounds
    map.fitBounds(
        [
            [south, west],
            [north, east],
        ],
        // The rule already padded the bounds (FIT_PADDING); plus a 48 px border, which only adds room.
        { padding: [48, 48], maxZoom: 16, animate: !first },
    )
}

function viewOf(map: L.Map): MapBounds {
    const bounds = map.getBounds()
    return {
        south: bounds.getSouth(),
        west: bounds.getWest(),
        north: bounds.getNorth(),
        east: bounds.getEast(),
    }
}
