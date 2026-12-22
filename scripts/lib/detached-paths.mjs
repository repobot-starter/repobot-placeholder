// packs/detached.json: starter paths that left the default starter
// (`paths`) and the kernel files that dropped their references to them
// (`coupled`). The platform's refresh and `spaceboy kernel upgrade` read it
// to keep that code in the projects that have it, so it is append-only: an
// entry dropped later would let the next upgrade delete a project's code.
// Every coupled file's last version before the cut sits in
// packs/detached-pre-cut.json (`files`, keyed by repo path); an upgrade
// lands that version on a project that still has the detached code.

export const DETACHED_FILE = "packs/detached.json"
export const PRE_CUT_FILE = "packs/detached-pre-cut.json"

/** Parses packs/detached.json text (undefined: no file, nothing detached). */
export function parseDetached(raw) {
    if (raw === undefined || raw === "") return { paths: [], coupled: [] }
    const parsed = JSON.parse(raw)
    const strings = (value, field) => {
        if (value === undefined) return []
        if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || entry === ""))
            throw new Error(`${DETACHED_FILE}: ${field} must be an array of repo paths`)
        return value
    }
    return { paths: strings(parsed.paths, "paths"), coupled: strings(parsed.coupled, "coupled") }
}

/** Entries present at the base but missing now ("paths: x", "coupled: y"). */
export function droppedDetachedEntries(before, after) {
    const dropped = []
    for (const field of ["paths", "coupled"]) {
        const now = new Set(after[field])
        for (const entry of before[field]) if (!now.has(entry)) dropped.push(`${field}: ${entry}`)
    }
    return dropped
}

/** Coupled files without their pre-cut copy in packs/detached-pre-cut.json. */
export function missingPreCutCopies(detached, preCutRaw) {
    const files = preCutRaw === undefined ? {} : (JSON.parse(preCutRaw).files ?? {})
    return detached.coupled.filter((file) => typeof files[file] !== "string")
}
