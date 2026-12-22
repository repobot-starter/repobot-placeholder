// Where LiveMap's tiles come from (docs/live.md "A live map"): one config
// value, MAP_TILES, read by the web and Android maps at run time from
// GET /api/_live/map, so the provider can change with a deploy and never
// needs an app update. The default is OpenStreetMap's public tiles, which
// suit development and light use only (their tile usage policy); a
// production default is still to be chosen.

export interface MapTiles {
    /** Raster tiles with `{z}`, `{x}` and `{y}`, over https. */
    url: string
    /** Plain text the map shows, as the provider requires. */
    attribution: string
    /** Where the attribution links to. */
    attributionUrl?: string
}

export const LIVE_MAP_PATH = "/_live/map"

export const DEFAULT_MAP_TILES: MapTiles = {
    url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
    attribution: "© OpenStreetMap contributors",
    attributionUrl: "https://www.openstreetmap.org/copyright",
}

let warned = false

/**
 * MAP_TILES, a JSON object `{ "url", "attribution", "attributionUrl"? }`;
 * absent or malformed, the default (a malformed value is logged once).
 */
export function mapTiles(env: NodeJS.ProcessEnv = process.env): MapTiles {
    const raw = env.MAP_TILES?.trim()
    if (!raw) return DEFAULT_MAP_TILES
    const parsed = parseMapTiles(raw)
    if (parsed) return parsed
    if (!warned) {
        warned = true
        console.warn(
            "[Live] MAP_TILES is not { url, attribution } with an https {z}/{x}/{y} url; using OpenStreetMap",
        )
    }
    return DEFAULT_MAP_TILES
}

function parseMapTiles(raw: string): MapTiles | undefined {
    let value: unknown
    try {
        value = JSON.parse(raw)
    } catch {
        return undefined
    }
    if (typeof value !== "object" || value === null) return undefined
    const { url, attribution, attributionUrl } = value as Record<string, unknown>
    if (typeof url !== "string" || !url.startsWith("https://")) return undefined
    if (!["{z}", "{x}", "{y}"].every((part) => url.includes(part))) return undefined
    if (typeof attribution !== "string" || attribution.trim() === "") return undefined
    if (
        attributionUrl !== undefined &&
        (typeof attributionUrl !== "string" || !attributionUrl.startsWith("https://"))
    )
        return undefined
    return { url, attribution, ...(attributionUrl ? { attributionUrl } : {}) }
}
