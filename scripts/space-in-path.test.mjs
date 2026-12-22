// A project folder whose path contains a space (agent session folders often
// do, e.g. "~/Claude Code/my app") must pass the same checks as any other.
// URL.pathname keeps a space as %20, so scripts that derived the repo root
// from `new URL(..., import.meta.url).pathname` read "/My%20Project/..." and
// failed with ENOENT inside `npm run check:all`.
//
// This copies the tracked tree into a temporary folder with spaces in its
// path and runs the check:all gates that need no node_modules from there,
// plus a static scan so the pattern cannot come back.
//
// Run: npm run test:space-path
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url))

function trackedFiles() {
    return execFileSync("git", ["ls-files", "-z"], { cwd: REPO_ROOT, encoding: "utf8" })
        .split("\0")
        .filter(Boolean)
}

let workDir
let projectDir

before(() => {
    workDir = mkdtempSync(path.join(tmpdir(), "space path "))
    projectDir = path.join(workDir, "My Project")
    mkdirSync(projectDir)
    for (const file of trackedFiles()) {
        mkdirSync(path.dirname(path.join(projectDir, file)), { recursive: true })
        cpSync(path.join(REPO_ROOT, file), path.join(projectDir, file), { verbatimSymlinks: true })
    }
})

after(() => {
    if (workDir) rmSync(workDir, { recursive: true, force: true })
})

function run(script, ...args) {
    return execFileSync(process.execPath, [script, ...args], {
        cwd: projectDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
    })
}

test("the copy really sits under a path with spaces", () => {
    assert.match(projectDir, / /)
})

test("check-scope reads a clientOnly manifest from a path with spaces", () => {
    writeFileSync(path.join(projectDir, "repobot.deploy.json"), JSON.stringify({ clientOnly: true }))
    try {
        const out = run("scripts/lib/check-scope.mjs")
        assert.match(out, /CHECK_BACKEND=false/)
    } finally {
        rmSync(path.join(projectDir, "repobot.deploy.json"))
    }
})

// The check:all gates that run on plain Node (no node_modules).
const NODE_ONLY_GATES = [
    ["scripts/check-theme-hardcoding.mjs"],
    ["scripts/verify-ds-pristine.mjs"],
    ["scripts/verify-pinned-tests.mjs"],
    ["scripts/verify-capability-declarations.mjs"],
    ["scripts/verify-pack-catalogs.mjs"],
    ["scripts/verify-manifest-routes.mjs"],
    ["scripts/verify-shell-containment.mjs"],
    ["scripts/verify-auth-surface.mjs"],
    ["scripts/check-auth-plumbing.mjs"],
    ["scripts/check-committed-endpoints.mjs"],
    ["scripts/check-phone-error-messages.mjs"],
    ["scripts/verify-pack-integrity.mjs"],
    ["scripts/check-agent-maps.mjs"],
    ["scripts/design/check.mjs", "--gate"],
]

for (const [script, ...args] of NODE_ONLY_GATES) {
    test(`${script} passes from a path with spaces`, () => {
        assert.doesNotThrow(() => run(script, ...args))
    })
}

test("no script derives a filesystem path from URL.pathname or a hand-built file:// URL", () => {
    const offenders = trackedFiles()
        .filter((file) => /\.(mjs|cjs|js)$/.test(file))
        .filter((file) => file !== "scripts/space-in-path.test.mjs")
        .filter((file) => {
            const source = readFileSync(path.join(REPO_ROOT, file), "utf8")
            return /import\.meta\.url\)\.pathname|`file:\/\/\$\{process\.argv/.test(source)
        })
    assert.deepEqual(offenders, [], "use fileURLToPath / pathToFileURL instead")
})
