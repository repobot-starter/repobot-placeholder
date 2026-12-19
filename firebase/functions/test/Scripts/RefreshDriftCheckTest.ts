import { expect } from "chai"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

// Guards scripts/refresh-drift-check.sh: for a change that touches src/Data it
// must pass when models and migrations agree and fail on real drift. The base
// is synthesised from HEAD (never touching the working tree) so the working
// tree differs from it under src/Data, as a PR's does against main.
const functionsDir = resolve(import.meta.dirname, "../..")
const idempotencyKeys = "firebase/functions/src/Data/IdempotencyKeys.ts"

function git(args: string[], env: NodeJS.ProcessEnv = {}): string {
    const r = spawnSync("git", args, { cwd: functionsDir, encoding: "utf8", env: { ...process.env, ...env } })
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`)
    return r.stdout.trim()
}

function baseWith(edit: (source: string) => string): string {
    const dir = mkdtempSync(join(tmpdir(), "refresh-drift-index-"))
    const env = {
        GIT_INDEX_FILE: join(dir, "index"),
        GIT_AUTHOR_NAME: "test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "test",
        GIT_COMMITTER_EMAIL: "test@example.com",
    }
    try {
        git(["read-tree", "HEAD"], env)
        const root = git(["rev-parse", "--show-toplevel"])
        const edited = edit(readFileSync(join(root, idempotencyKeys), "utf8"))
        const blob = spawnSync("git", ["hash-object", "-w", "--stdin"], {
            cwd: root,
            input: edited,
            encoding: "utf8",
        })
        git(["update-index", "--cacheinfo", `100644,${blob.stdout.trim()},${idempotencyKeys}`], env)
        const tree = git(["write-tree"], env)
        return git(["commit-tree", tree, "-p", "HEAD", "-m", "synthetic base"], env)
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
}

function runScript(base: string) {
    return spawnSync("bash", ["scripts/refresh-drift-check.sh"], {
        cwd: functionsDir,
        encoding: "utf8",
        env: { ...process.env, KERNEL_REFRESH_BASE: base },
        timeout: 180_000,
    })
}

describe("refresh-drift-check.sh", function () {
    this.timeout(200_000)
    before(function () {
        if (!process.env.DATABASE_URL) this.skip()
    })

    it("passes for a change to src/Data with no real drift", function () {
        const r = runScript(baseWith((s) => s + "\n// comment only\n"))
        expect(r.status, r.stdout + r.stderr).to.equal(0)
        expect(r.stdout).to.contain("drift-check: OK")
    })

    it("fails when src/Data models something the migrations do not create", function () {
        const r = runScript(
            baseWith((s) =>
                s.replace(
                    'rowId: text("row_id").notNull(),',
                    'rowId: text("row_id").notNull(),\n    drifted: text("drifted"),',
                ),
            ),
        )
        expect(r.status, r.stdout + r.stderr).to.not.equal(0)
        expect(r.stdout + r.stderr).to.contain("FAILED")
    })
})
