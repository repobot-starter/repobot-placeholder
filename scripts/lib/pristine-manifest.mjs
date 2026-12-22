// One entry of a surface's .pristine-manifest.json: the file's sha256, or
// { "sha256": ..., "upgradeOnly": true } for a kernel file that a kernel
// refresh does not deliver; it arrives with `spaceboy kernel upgrade`
// (docs/kernels.md, "Upgrade-only migrations"). The file is still the
// kernel's: listed, hashed, and trusted by the platform's migrations check.
// The platform's refresh (KernelRefreshService) reads string entries only.

/** The entry's sha256 (either form); undefined for anything else. */
export function entryHash(entry) {
    if (typeof entry === "string") return entry
    return isUpgradeOnly(entry) ? entry.sha256 : undefined
}

/** Whether the entry is marked upgrade-only. */
export function isUpgradeOnly(entry) {
    return typeof entry === "object" && entry !== null && entry.upgradeOnly === true && typeof entry.sha256 === "string"
}

/** What a kernel refresh delivers from a manifest: path -> sha256, upgrade-only entries left out. */
export function refreshDelivered(manifest) {
    return Object.fromEntries(Object.entries(manifest).filter(([, entry]) => typeof entry === "string"))
}
