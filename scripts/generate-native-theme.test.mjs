import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

const kernel = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const SWIFT = "ios/App/View/Theme/GeneratedTheme.swift"
const KOTLIN = "android/app/src/main/kotlin/com/baseapp/android/view/theme/GeneratedTheme.kt"

function freshProject(manifest) {
    const root = mkdtempSync(path.join(tmpdir(), "native-theme-"))
    mkdirSync(path.join(root, "scripts"))
    copyFileSync(
        path.join(kernel, "scripts/generate-native-theme.mjs"),
        path.join(root, "scripts/generate-native-theme.mjs"),
    )
    copyFileSync(path.join(kernel, "repobot.theme.json"), path.join(root, "repobot.theme.json"))
    for (const f of [SWIFT, KOTLIN]) {
        mkdirSync(path.dirname(path.join(root, f)), { recursive: true })
    }
    if (manifest) {
        writeFileSync(path.join(root, "repobot.deploy.json"), JSON.stringify(manifest))
    }
    return root
}

const run = (root, ...args) =>
    spawnSync("node", ["scripts/generate-native-theme.mjs", ...args], { cwd: root, encoding: "utf8" })

function listFiles(dir, base = dir) {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory()
            ? listFiles(path.join(dir, e.name), base)
            : [path.relative(base, path.join(dir, e.name))],
    )
}

test("a fresh project: codegen writes only the current layout and check is clean", () => {
    const root = freshProject()
    try {
        const before = new Set(listFiles(root))
        assert.equal(run(root).status, 0)
        const added = listFiles(root)
            .filter((f) => !before.has(f))
            .sort()
        assert.deepEqual(added, [KOTLIN, SWIFT].sort())
        assert.equal(run(root, "--check").status, 0)
    } finally {
        rmSync(root, { recursive: true, force: true })
    }
})

test("check names the exact stale file", () => {
    const root = freshProject()
    try {
        run(root)
        writeFileSync(path.join(root, SWIFT), "// edited\n")
        const r = run(root, "--check")
        assert.equal(r.status, 1)
        assert.match(r.stderr, new RegExp(SWIFT.replaceAll("/", "\\/")))
        assert.match(r.stderr, /npm run codegen/)
    } finally {
        rmSync(root, { recursive: true, force: true })
    }
})

test("a shipped platform whose native directory is gone warns, passes and writes nothing there", () => {
    const root = freshProject({ platforms: ["WEB", "IOS"] })
    try {
        rmSync(path.join(root, "ios"), { recursive: true })
        for (const args of [[], ["--check"]]) {
            const r = run(root, ...args)
            assert.equal(r.status, 0, r.stderr)
            assert.match(r.stderr, /WARNING: skipped ios\/App\/View\/Theme\/GeneratedTheme\.swift/)
        }
        assert.equal(existsSync(path.join(root, "ios")), false)
    } finally {
        rmSync(root, { recursive: true, force: true })
    }
})

test("a platform the project does not ship may lack its native directory", () => {
    const root = freshProject({ platforms: ["WEB"] })
    try {
        rmSync(path.join(root, "ios"), { recursive: true })
        const r = run(root)
        assert.equal(r.status, 0)
        assert.equal(existsSync(path.join(root, "ios")), false)
        assert.ok(readFileSync(path.join(root, KOTLIN), "utf8").includes("GeneratedTheme"))
    } finally {
        rmSync(root, { recursive: true, force: true })
    }
})
