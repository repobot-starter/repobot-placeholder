// The kernel's migrations manifest lists every kernel migration with its
// sha256. The platform recognises the kernel's own migrations only by this
// manifest (as held at a project's starter baseline), so a file missing here
// is judged like a project's own migration and may be refused on existing
// projects (20261217T130000__job_run_continuations.sql was).
//
// An upgrade-only migration (docs/kernels.md) is listed too, as
// { sha256, upgradeOnly: true }: still the kernel's, never delivered by a
// refresh. The platform reads exactly these two entry forms.

import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { entryHash, isUpgradeOnly, refreshDelivered } from "./lib/pristine-manifest.mjs"

const dir = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "firebase",
    "functions",
    "migrations",
)
const manifest = JSON.parse(readFileSync(path.join(dir, ".pristine-manifest.json"), "utf8"))

test("every kernel migration is in the migrations manifest, with its content's sha256", () => {
    const files = readdirSync(dir)
        .filter((name) => name.endsWith(".sql"))
        .sort()
    for (const name of files) {
        const hash = createHash("sha256")
            .update(readFileSync(path.join(dir, name)))
            .digest("hex")
        assert.equal(
            entryHash(manifest[name]),
            hash,
            `${name}: missing from or stale in migrations/.pristine-manifest.json`,
        )
    }
    assert.deepEqual(
        Object.keys(manifest).filter((name) => !files.includes(name)),
        [],
        "manifest entries without a file",
    )
})

test("every entry is a sha256, or exactly { sha256, upgradeOnly: true }", () => {
    for (const [name, entry] of Object.entries(manifest)) {
        if (typeof entry === "string") continue
        assert.deepEqual(Object.keys(entry).sort(), ["sha256", "upgradeOnly"], name)
        assert.ok(isUpgradeOnly(entry), name)
    }
})

test("an upgrade-only migration is listed, marked, and not delivered by a refresh", () => {
    const name = "20261217T130000__job_run_continuations.sql"
    assert.ok(isUpgradeOnly(manifest[name]), `${name} is marked upgradeOnly`)
    assert.equal(refreshDelivered(manifest)[name], undefined, `${name} is not refresh-delivered`)
    // Every unmarked migration is delivered.
    assert.deepEqual(
        Object.keys(refreshDelivered(manifest)).sort(),
        Object.keys(manifest)
            .filter((other) => !isUpgradeOnly(manifest[other]))
            .sort(),
    )
})
