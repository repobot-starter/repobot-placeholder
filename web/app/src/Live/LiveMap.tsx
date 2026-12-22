import React from "react"
import * as styles from "./LiveMap.styles.css"

export type LiveMapMarkerTone = "accent" | "success" | "danger" | "info" | "warning"

export interface LiveMapMarker {
    /**
     * The marker's stable id, used as is: its `data-testid` (so a check finds
     * `[data-testid="courier"]`), and what `follow` and `fit` name.
     * Unique within one map.
     */
    name: string
    lat: number
    lng: number
    /** Read by screen readers and shown on hover; defaults to `name`. */
    label?: string
    tone?: LiveMapMarkerTone
}

export interface LiveMapProps {
    /** The markers to show. Falsy entries are skipped, so `delivery && {...}` works inline. */
    markers: ReadonlyArray<LiveMapMarker | null | undefined | false>
    /**
     * Keep these markers in view (default: every marker). The map fits them
     * once, then moves only when one nears an edge, so a moving marker moves
     * across the map. The default for a delivery, a delivery or a run.
     */
    fit?: readonly string[]
    /**
     * Navigation screens only: keep this marker centred, so the map moves
     * under it and the marker itself stays still on screen.
     */
    follow?: string
    /** The map element's `data-testid`. */
    testId?: string
    /** The map's accessible name. */
    label?: string
    height?: number | string
}

// Leaflet loads as its own chunk, so pages without a map never pay for it.
const LiveMapBody = React.lazy(() => import("./LiveMapLeaflet"))

/**
 * A map of named markers that keeps the live ones in view. Feed it from
 * `live.query` and a moving marker moves across the map:
 *
 * ```tsx
 * useEffect(() => live.query<Delivery>(`/api/deliveries/${id}`, { on: "deliveries", ids: [id] }).subscribe(setDelivery), [id])
 * <LiveMap testId="map" markers={[
 *     delivery && { name: "shop", ...delivery.shop, tone: "success" },
 *     delivery && { name: "home", ...delivery.home, tone: "danger" },
 *     delivery?.courier && { name: "courier", ...delivery.courier },
 * ]} />
 * ```
 *
 * Tiles come from the app's `GET /api/_live/map` (MAP_TILES), read at run time.
 */
export function LiveMap({
    markers,
    fit,
    follow,
    testId,
    label = "Map",
    height = 320,
}: LiveMapProps): React.ReactElement {
    const shown = markers.filter((marker): marker is LiveMapMarker => Boolean(marker))
    return (
        <div className={styles.map} style={{ height }} data-testid={testId} role="region" aria-label={label}>
            <React.Suspense fallback={<span className={styles.loading} data-design-loading="" />}>
                <LiveMapBody markers={shown} follow={follow} fit={fit} />
            </React.Suspense>
        </div>
    )
}
