import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import {
    DETACHED_FILE,
    droppedDetachedEntries,
    missingPreCutCopies,
    parseDetached,
    PRE_CUT_FILE,
} from "./lib/detached-paths.mjs"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const detached = parseDetached(readFileSync(path.join(repoRoot, DETACHED_FILE), "utf8"))

test("every coupled file ships its pre-cut copy in packs/detached-pre-cut.json", () => {
    assert.deepEqual(
        missingPreCutCopies(detached, readFileSync(path.join(repoRoot, PRE_CUT_FILE), "utf8")),
        [],
    )
})

test("detached paths are gone from the starter, coupled files are still in it", () => {
    for (const entry of detached.paths)
        assert.ok(!existsSync(path.join(repoRoot, entry)), `${entry} is detached`)
    for (const file of detached.coupled)
        assert.ok(existsSync(path.join(repoRoot, file)), `${file} is a kernel file`)
})

test("dropping an entry is reported; adding one is not", () => {
    const before = { paths: ["ios/App/View/Games/"], coupled: ["ios/App/View/Root/RootView.swift"] }
    assert.deepEqual(
        droppedDetachedEntries(before, { paths: ["ios/App/View/Games/", "x/"], coupled: before.coupled }),
        [],
    )
    assert.deepEqual(droppedDetachedEntries(before, { paths: [], coupled: [] }), [
        "paths: ios/App/View/Games/",
        "coupled: ios/App/View/Root/RootView.swift",
    ])
})

test("a missing file detaches nothing; a malformed one is refused", () => {
    assert.deepEqual(parseDetached(undefined), { paths: [], coupled: [] })
    assert.throws(() => parseDetached('{"paths": "ios/"}'), /paths must be an array/)
})
