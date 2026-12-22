// What LiveMap's view should do after its markers change: the same rule on
// web, iPhone (ios/App/Live/LiveMap.swift) and Android (live/LiveMap.kt).
// Pure, so it is tested without a map.

export interface LatLng {
    lat: number
    lng: number
}

export interface MapBounds {
    south: number
    west: number
    north: number
    east: number
}

export type MapViewChange = { kind: "center"; at: LatLng } | { kind: "fit"; bounds: MapBounds } | null

/** The share of the view's width and height kept clear at each edge before the view moves. */
export const EDGE_MARGIN = 0.1

/**
 * A fit pads the markers' bounds by this share of their span on every side,
 * so after a fit each marker sits at least 0.25 / 1.5 = 17% from an edge,
 * well inside EDGE_MARGIN: the next update never refits. The map only adds
 * room to this (aspect ratio, whole zoom levels), never takes it away.
 */
export const FIT_PADDING = 0.25

export function boundsOf(points: readonly LatLng[]): MapBounds | null {
    if (points.length === 0) return null
    let south = points[0].lat
    let north = south
    let west = points[0].lng
    let east = west
    for (const point of points) {
        south = Math.min(south, point.lat)
        north = Math.max(north, point.lat)
        west = Math.min(west, point.lng)
        east = Math.max(east, point.lng)
    }
    return { south, west, north, east }
}

/** The bounds grown by FIT_PADDING of their span on every side. */
export function padded(bounds: MapBounds): MapBounds {
    const lat = (bounds.north - bounds.south) * FIT_PADDING
    const lng = (bounds.east - bounds.west) * FIT_PADDING
    return {
        south: bounds.south - lat,
        west: bounds.west - lng,
        north: bounds.north + lat,
        east: bounds.east + lng,
    }
}

/** Whether the point lies inside the view, at least EDGE_MARGIN from every edge. */
export function insideView(view: MapBounds, point: LatLng): boolean {
    const latPad = (view.north - view.south) * EDGE_MARGIN
    const lngPad = (view.east - view.west) * EDGE_MARGIN
    return (
        point.lat >= view.south + latPad &&
        point.lat <= view.north - latPad &&
        point.lng >= view.west + lngPad &&
        point.lng <= view.east - lngPad
    )
}

/**
 * `follow` names a marker to keep centred; otherwise the markers named in
 * `fit` (default: every marker) stay in view. The view moves only when it
 * must: on the first markers (`current` null), or when a kept marker has
 * left the inner view, so a person who pans or zooms is not fought on every
 * update. A followed marker that does not exist yet falls back to `fit`.
 */
export function nextView(
    markers: readonly (LatLng & { name: string })[],
    current: MapBounds | null,
    options: { follow?: string; fit?: readonly string[] } = {},
): MapViewChange {
    const followed = options.follow === undefined ? undefined : markers.find((m) => m.name === options.follow)
    if (followed) return { kind: "center", at: { lat: followed.lat, lng: followed.lng } }
    const kept = options.fit ? markers.filter((m) => options.fit?.includes(m.name)) : markers
    const bounds = boundsOf(kept)
    if (!bounds) return null
    if (current && kept.every((m) => insideView(current, m))) return null
    return { kind: "fit", bounds: padded(bounds) }
}

/** The position `t` (0 to 1) of the way from `from` to `to`, eased in and out. */
export function interpolate(from: LatLng, to: LatLng, t: number): LatLng {
    const clamped = Math.min(1, Math.max(0, t))
    const eased = clamped < 0.5 ? 2 * clamped * clamped : 1 - (-2 * clamped + 2) ** 2 / 2
    return { lat: from.lat + (to.lat - from.lat) * eased, lng: from.lng + (to.lng - from.lng) * eased }
}
