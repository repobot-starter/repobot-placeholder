// Projects made from the last v11 and the last v12 kernels survive the
// upgrade to this kernel: after the platform's kernel refresh, their backend
// and web app type-check and every email renders, with and without the
// app's own email templates; a later refresh never touches the app-owned
// seed files; and a project's own icons and first page are never replaced
// by the starter's neutral defaults.
//
// How an upgrade lands: the platform's KernelRefreshService discovers every
// directory with a .pristine-manifest.json in the new kernel and, per path
// whose manifest hash changed between the project's (old) manifest and the
// new one (classifyKernelPaths): adds it when the project lacks it,
// replaces it when the project's copy is pristine, deletes it when the new
// kernel dropped it and the copy is pristine, and leaves anything drifted
// to an agent. A project with no manifest for a surface yet treats a copy
// whose bytes are in the kernel's .pristine-history.json as unedited.
// Files outside a manifest surface (Config/, Graphql operations, Data/,
// generated/, scripts/) are NOT delivered; kernel code in a surface must
// compile against their older versions. `refresh()` below
// is that rule, applied to a real v11 tree (`git archive` of V11_REF).
//
//   npm run test:kernel-upgrade      (needs the V11_REF commit; CI fetches it)

import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { kernelWiringWarnings } from "./capabilities/kernel-wiring.mjs"
import { isDerivedProject } from "./lib/kernel-only.mjs"
import { refreshDelivered } from "./lib/pristine-manifest.mjs"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
/** The last kernel at contract v11 (main before the direction-tokens change). */
const V11_REF = process.env.KERNEL_UPGRADE_BASE ?? "3288343fbaf94d962c4633e700c7d5f4f13dba7b"
/** The last kernel at contract v12 (main before kernel train 1). */
const V12_REF = process.env.KERNEL_UPGRADE_BASE_V12 ?? "faa31adc49cfebf19ce270f82a3e369ceaf878c9"
/**
 * A v13 kernel from before personal access tokens and live updates (main
 * before #51): the starter Tradedesk refreshed from in the live-updates
 * acceptance, whose refresh left live updates unable to work in a browser.
 */
const V13_REF = process.env.KERNEL_UPGRADE_BASE_V13 ?? "3bb1961fb200d114a38ff1970b3204cdaec64e3a"
const seeds = JSON.parse(readFileSync(path.join(repoRoot, "scripts/kernel-seed-files.json"), "utf8")).files
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex")
const git = (...args) => execFileSync("git", ["-C", repoRoot, ...args], { maxBuffer: 256 * 1024 * 1024 })

/** The platform's per-path decision (KernelRefreshService.classifyKernelPaths). */
export function classify({ oldHash, newHash, customerHash }) {
    if (newHash === undefined) {
        if (customerHash === undefined) return "skip"
        return customerHash === oldHash ? "remove" : "conflict"
    }
    if (customerHash === newHash) return "skip"
    if (customerHash === undefined) return "add"
    if (oldHash !== undefined && customerHash === oldHash) return "replace"
    return "conflict"
}

function* surfaces(dir, rel = "") {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (["node_modules", ".git", ".dev", "dist", "lib"].includes(entry.name)) continue
        if (entry.isDirectory()) yield* surfaces(path.join(dir, entry.name), path.join(rel, entry.name))
        else if (entry.name === ".pristine-manifest.json") yield rel
    }
}

/**
 * Refreshes every kernel surface of `project` to the kernel at `kernelRoot`
 * (default: this kernel); returns the decisions by repo path.
 */
function refresh(project, kernelRoot = repoRoot) {
    const decisions = {}
    for (const surface of surfaces(kernelRoot)) {
        // Upgrade-only entries are not delivered (KernelRefreshService reads string entries only).
        const next = refreshDelivered(
            JSON.parse(readFileSync(path.join(kernelRoot, surface, ".pristine-manifest.json"), "utf8")),
        )
        const ownManifest = path.join(project, surface, ".pristine-manifest.json")
        const hasManifest = existsSync(ownManifest)
        const old = hasManifest ? refreshDelivered(JSON.parse(readFileSync(ownManifest, "utf8"))) : {}
        // A project that predates the surface's manifest: a copy whose bytes
        // the kernel once shipped (.pristine-history.json) counts as unedited.
        const historyFile = path.join(kernelRoot, surface, ".pristine-history.json")
        const history =
            !hasManifest && existsSync(historyFile) ? JSON.parse(readFileSync(historyFile, "utf8")) : {}
        for (const file of new Set([...Object.keys(old), ...Object.keys(next)])) {
            if (old[file] === next[file]) continue
            const target = path.join(project, surface, file)
            const customerHash = existsSync(target) ? sha(readFileSync(target)) : undefined
            const decision = classify({
                oldHash: history[file]?.includes(customerHash) ? customerHash : old[file],
                newHash: next[file],
                customerHash,
            })
            decisions[`${surface}/${file}`] = decision
            if (decision === "add" || decision === "replace") {
                mkdirSync(path.dirname(target), { recursive: true })
                cpSync(path.join(kernelRoot, surface, file), target)
            }
            if (decision === "remove") rmSync(target)
        }
        mkdirSync(path.dirname(ownManifest), { recursive: true })
        cpSync(path.join(kernelRoot, surface, ".pristine-manifest.json"), ownManifest)
    }
    return decisions
}

/**
 * The refresh's decisions that need an agent, apart from the route
 * registry: App.tsx and its seed Router.ts became a surface (the route
 * registry, docs/kernel-changelog.md), so every older project's copies conflict once
 * and its refresh agent moves the project's own <Route>s into registry
 * entries. Until it does, the project keeps building on its old App.tsx.
 */
const ROUTE_REGISTRY = ["web/app/src/App.tsx", "web/app/src/Config/Router.ts"]
function conflictsBeyondRouteRegistry(decisions) {
    for (const file of ROUTE_REGISTRY)
        assert.equal(decisions[file], "conflict", `${file} goes to the refresh agent`)
    return Object.entries(decisions).filter(
        ([file, decision]) => decision === "conflict" && !ROUTE_REGISTRY.includes(file),
    )
}

function projectAt(ref) {
    const root = mkdtempSync(path.join(tmpdir(), "kernel-upgrade-"))
    // The whole tree but the native apps and docs (not part of these builds).
    const archive = git("archive", ref, "--", ".", ":(exclude)ios", ":(exclude)android", ":(exclude)docs")
    execFileSync("tar", ["-x", "-C", root], { input: archive, maxBuffer: 256 * 1024 * 1024 })
    for (const dir of ["", "firebase/functions", "web/app", "web/design-system", "web/core"]) {
        const modules = path.join(repoRoot, dir, "node_modules")
        if (existsSync(modules) && existsSync(path.join(root, dir)))
            symlinkSync(modules, path.join(root, dir, "node_modules"))
    }
    return root
}

const v11Project = () => projectAt(V11_REF)
const v12Project = () => projectAt(V12_REF)

/** The kernel tree at `ref` (no node_modules): an older kernel a project was refreshed to. */
function kernelAt(ref) {
    const root = mkdtempSync(path.join(tmpdir(), "kernel-at-"))
    const archive = git("archive", ref, "--", ".", ":(exclude)ios", ":(exclude)android", ":(exclude)docs")
    execFileSync("tar", ["-x", "-C", root], { input: archive, maxBuffer: 256 * 1024 * 1024 })
    return root
}

const GIT_IDENTITY = {
    GIT_AUTHOR_NAME: "Kernel upgrade test",
    GIT_AUTHOR_EMAIL: "kernel-upgrade@example.test",
    GIT_COMMITTER_NAME: "Kernel upgrade test",
    GIT_COMMITTER_EMAIL: "kernel-upgrade@example.test",
}
function projectGit(project, args, options = {}) {
    return spawnSync("git", ["-C", project, "-c", "core.hooksPath=/dev/null", ...args], {
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
        ...options,
        env: { ...process.env, ...GIT_IDENTITY, ...options.env },
    })
}
function projectGitOk(project, args, options) {
    const result = projectGit(project, args, options)
    assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}${result.stdout}`)
    return result.stdout.trim()
}

/** Makes `project` (a starter tree) a git repo whose first commit, tagged `starter`, is that starter. */
function starterRepo(project) {
    projectGitOk(project, ["init", "-q", "-b", "main"])
    writeFileSync(path.join(project, ".git/info/exclude"), "node_modules\n")
    commitAll(project, "starter")
    projectGitOk(project, ["tag", "starter"])
}
function commitAll(project, message) {
    projectGitOk(project, ["add", "-A"])
    projectGitOk(project, ["commit", "-q", "--allow-empty", "-m", message])
}

/**
 * `spaceboy kernel upgrade`, as the CLI does it (starterUpgrade.ts): this
 * kernel's tree (its working tree, tracked and new files, ios/android/docs
 * left out like the project) is committed as a child of the project's
 * starter commit (BASE), then merged into the project's HEAD with real
 * `git merge`. Returns the conflicted paths; the merge is left in progress
 * when there are any.
 */
function upgrade(project) {
    const index = path.join(project, ".git", "kernel-upgrade-index")
    const kernelTree = (args) => {
        const result = spawnSync(
            "git",
            ["--git-dir", path.join(project, ".git"), "--work-tree", repoRoot, ...args],
            {
                cwd: repoRoot,
                encoding: "utf8",
                maxBuffer: 256 * 1024 * 1024,
                env: { ...process.env, GIT_INDEX_FILE: index },
            },
        )
        assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`)
        return result.stdout.trim()
    }
    kernelTree(["add", "-A", "--", "."])
    kernelTree(["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", "ios", "android", "docs"])
    const tree = kernelTree(["write-tree"])
    rmSync(index, { force: true })
    const theirs = projectGitOk(project, [
        "commit-tree",
        tree,
        "-p",
        "starter",
        "-m",
        "Spaceboy starter (this kernel)",
    ])
    const merge = projectGit(project, ["merge", "--no-edit", "-q", theirs])
    const conflicts = projectGitOk(project, ["diff", "--name-only", "--diff-filter=U"])
        .split("\n")
        .filter((file) => file !== "")
    if (conflicts.length === 0) assert.equal(merge.status, 0, `${merge.stderr}${merge.stdout}`)
    return conflicts
}

/** v19's upgrade-only web map (it imports Leaflet, an app-owned dependency). */
const LIVE_MAP_WEB = [
    "web/app/src/Live/LiveMap.tsx",
    "web/app/src/Live/LiveMapLeaflet.tsx",
    "web/app/tests/Live/LiveMap.test.tsx",
]

/** v18's upgrade-only migration (excluded from the migrations manifest). */
const CONTINUATIONS_MIGRATION = "20261217T130000__job_run_continuations.sql"

/** The changelog's rule for a seed file that conflicts in an upgrade: keep yours, then finish the merge. */
function keepOursAndCommit(project, files) {
    for (const file of files) {
        projectGitOk(project, ["checkout", "--ours", "--", file])
        projectGitOk(project, ["add", "--", file])
    }
    projectGitOk(project, ["commit", "-q", "--no-edit"])
}

const contractVersion = (root) =>
    JSON.parse(readFileSync(path.join(root, "kernel-contract.json"), "utf8")).version

/** The app's own live updates, as a project adds them (docs/live.md). */
function addLiveUpdates(root) {
    const live = path.join(root, "firebase/functions/src/Services/Live/LiveTopics.ts")
    writeFileSync(
        live,
        `import { liveTopic, LiveTopicRegistry } from "./LiveTopicRules.js"

export const liveTopics: LiveTopicRegistry = {
    fills: liveTopic.ownData(),
}
`,
    )
    const domain = path.join(root, "firebase/functions/src/Services/Desk")
    mkdirSync(domain, { recursive: true })
    writeFileSync(
        path.join(domain, "DeskService.ts"),
        `import { liveService } from "../Live/LiveService.js"

/** After a fill commits: the trader's open pages refetch. */
export async function fillRecorded(userId: string): Promise<void> {
    await liveService.publish({ key: "fills", userId })
}
`,
    )
    const deployPath = path.join(root, "repobot.deploy.json")
    const deploy = existsSync(deployPath) ? JSON.parse(readFileSync(deployPath, "utf8")) : {}
    deploy.capabilities = [...(deploy.capabilities ?? []), "DATABASE", "AUTH", "LIVE"]
    writeFileSync(deployPath, `${JSON.stringify(deploy, null, 4)}\n`)
}

/** The capability check a project runs (npm run check:all), on the project's own copy. */
function capabilityCheck(root) {
    const result = spawnSync(process.execPath, ["scripts/verify-capability-declarations.mjs", root], {
        cwd: root,
        encoding: "utf8",
    })
    return { ok: result.status === 0, output: `${result.stdout}${result.stderr}` }
}

const LIVE_PROBE_ORIGIN = "https://desk.example.test"
/**
 * A browser page's liveTicket through the project's own GraphQL server
 * (GraphqlServer.ts, its context and the kernel resolver), with live
 * updates on. No database: the principal is the signed-in trader's, as
 * PrincipalService would hydrate it, and AUTH_MODE=local has no sessions to
 * look up. Returns the ticket's claims.
 */
function browserLiveTicket(root) {
    const probe = `
const slug = Buffer.from("desk-dev-a1b2c3").toString("base64url")
Object.assign(process.env, {
    NODE_ENV: "test",
    AUTH_MODE: "local",
    LOCAL_AUTH_SECRET: "aa".repeat(32),
    PAYMENTS_MODE: "local",
    STORAGE_MODE: "local",
    JOBS_MODE: "local",
    ELEVENLABS_MODE: "local",
    DATABASE_URL: "postgres://probe:probe@127.0.0.1:9/probe",
    LIVE_URL: "https://live-relay.example.test",
    LIVE_PUBLISH_KEY: "lp1." + slug + ".c2VjcmV0",
    LIVE_TICKET_KEY: "probe-ticket-key",
})
const { principalService } = await import("./src/Services/Identity/PrincipalService.ts")
principalService.principalFromAuthorizationHeader = async () => ({
    authSubject: "probe-subject",
    email: "trader@example.test",
    userId: "user_probe",
})
const { buildGraphqlExpressApp } = await import("./src/Graphql/GraphqlServer.ts")
const server = buildGraphqlExpressApp().listen(0, "127.0.0.1")
await new Promise((resolve) => server.once("listening", resolve))
const response = await fetch("http://127.0.0.1:" + server.address().port + "/", {
    method: "POST",
    headers: {
        "content-type": "application/json",
        origin: ${JSON.stringify(LIVE_PROBE_ORIGIN)},
        authorization: "Bearer probe",
    },
    body: JSON.stringify({ query: 'mutation { liveTicket(input: { topics: [{ key: "fills" }] }) { ticket } }' }),
})
console.log(JSON.stringify(await response.json()))
server.close()
process.exit(0)
`
    const out = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", probe], {
        cwd: path.join(root, "firebase/functions"),
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
    })
    const body = JSON.parse(out.trim().split("\n").pop())
    assert.equal(body.errors, undefined, JSON.stringify(body.errors))
    const [, payload] = body.data.liveTicket.ticket.split(".")
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))
}

const tsc = path.join(repoRoot, "node_modules/typescript/bin/tsc")
function typecheck(cwd) {
    const result = spawnSync(process.execPath, [tsc, "-p", "tsconfig.json", "--noEmit"], {
        cwd,
        encoding: "utf8",
    })
    return { ok: result.status === 0, output: `${result.stdout}${result.stderr}`.slice(0, 4000) }
}

/** What a project's build does before compiling: regenerate generated/ from the (refreshed) SDL. */
function prebuild(root) {
    execFileSync("bash", ["prebuild.sh"], {
        cwd: path.join(root, "firebase/functions"),
        env: { ...process.env, PREBUILD_FORCE: "1" },
        stdio: "pipe",
    })
}

function renderEmails(root) {
    const out = execFileSync(
        process.execPath,
        ["--import", "tsx", "scripts/render-emails.ts", "--site-url", "http://localhost:5173"],
        {
            cwd: path.join(root, "firebase/functions"),
            encoding: "utf8",
            maxBuffer: 64 * 1024 * 1024,
        },
    )
    return JSON.parse(out).messages.map((message) => message.id)
}

function reachable(ref) {
    try {
        git("cat-file", "-e", `${ref}^{commit}`)
        return true
    } catch {
        try {
            git("fetch", "--depth=1", "origin", ref)
            return true
        } catch {
            return false
        }
    }
}

let available = true
let availableV12 = true
let availableV13 = true
before(() => {
    available = reachable(V11_REF)
    availableV12 = reachable(V12_REF)
    availableV13 = reachable(V13_REF)
})

const made = []
after(() => {
    for (const dir of made) rmSync(dir, { recursive: true, force: true })
})

describe("kernel upgrade from the last v11 kernel", () => {
    test("seed files are listed in their surface's manifest with frozen bytes", () => {
        for (const [file, frozen] of Object.entries(seeds)) {
            const surface = [...surfaces(repoRoot)].find((dir) => file.startsWith(`${dir}/`))
            assert.ok(surface, `${file} lives in a manifest surface`)
            const manifest = JSON.parse(
                readFileSync(path.join(repoRoot, surface, ".pristine-manifest.json"), "utf8"),
            )
            assert.equal(
                manifest[file.slice(surface.length + 1)],
                frozen,
                `${file} is listed with its frozen hash`,
            )
            // The seed's bytes are frozen in the kernel only: a project owns
            // its copy from the first refresh on (kernel-seed-files.json), and
            // codegen:emails rewrites EmailBrand.generated.ts with its brand.
            // The manifest entry above is what keeps refreshes off it.
            if (isDerivedProject(repoRoot)) continue
            assert.equal(sha(readFileSync(path.join(repoRoot, file))), frozen, `${file} has its frozen bytes`)
        }
    })

    test("with no app templates: refreshed, it builds and every email renders", (t) => {
        if (!available) return t.skip(`kernel ${V11_REF} is not reachable (set KERNEL_UPGRADE_BASE)`)
        const root = v11Project()
        made.push(root)
        const decisions = refresh(root)
        assert.equal(decisions["firebase/functions/src/Services/Mail/AppMailTemplates.ts"], "add")
        assert.equal(decisions["firebase/functions/src/Services/Identity/TestPersonaSeed.ts"], "add")
        const conflicts = conflictsBeyondRouteRegistry(decisions)
        assert.deepEqual(conflicts, [], "an untouched v11 project refreshes without conflicts")
        prebuild(root)
        const backend = typecheck(path.join(root, "firebase/functions"))
        assert.ok(backend.ok, backend.output)
        const web = typecheck(path.join(root, "web/app"))
        assert.ok(web.ok, web.output)
        const ids = renderEmails(root)
        assert.ok(ids.includes("auth-magicLink") && ids.includes("purchaseReceipt"), ids.join(", "))
    })

    test("with app templates and its own email brand: a later refresh leaves them alone, it builds, the app email renders", (t) => {
        if (!available) return t.skip(`kernel ${V11_REF} is not reachable (set KERNEL_UPGRADE_BASE)`)
        const root = v11Project()
        made.push(root)
        refresh(root)
        const mail = path.join(root, "firebase/functions/src/Services/Mail")
        const own = `import type { HtmlMailTemplate, MailTemplate } from "./MailTemplates.js"

export const appMailTemplates = {
    pickupLogged: {
        subject: "Pickup logged on {{street}}",
        content: {
            headline: "Pickup logged",
            paragraphs: ["**{{rider}}** logged {{count}} parcels on {{street}}."],
            reason: "You received this because you ride for the co-op.",
        },
    },
} satisfies Record<string, MailTemplate | HtmlMailTemplate>

export const appMailSamples: Record<keyof typeof appMailTemplates, Record<string, string>> = {
    pickupLogged: { street: "Call Lane", rider: "Imani", count: "3" },
}
`
        writeFileSync(path.join(mail, "AppMailTemplates.ts"), own)
        const brand = path.join(mail, "EmailBrand.generated.ts")
        writeFileSync(brand, readFileSync(brand, "utf8").replace('name: ""', 'name: "Parcelhop"'))
        const ownBrand = readFileSync(brand, "utf8")
        // Refresh again (this kernel to itself, as a later kernel that did not
        // change the seeds would): nothing touches the app's files.
        const again = refresh(root)
        assert.deepEqual(again, {})
        assert.equal(readFileSync(path.join(mail, "AppMailTemplates.ts"), "utf8"), own)
        assert.equal(readFileSync(brand, "utf8"), ownBrand)
        prebuild(root)
        const backend = typecheck(path.join(root, "firebase/functions"))
        assert.ok(backend.ok, backend.output)
        // The send path renders the app's email (a v11 project's own
        // scripts/render-emails.ts is not refreshed, so it lists kernel ones).
        const rendered = execFileSync(
            process.execPath,
            [
                "--import",
                "tsx",
                "--input-type=module",
                "-e",
                'const { renderMailTemplate } = await import("./src/Services/Mail/MailTemplates.ts"); const m = renderMailTemplate("pickupLogged", { street: "Call Lane", rider: "Imani", count: "3" }); console.log(JSON.stringify({ subject: m.subject, text: m.text }))',
            ],
            { cwd: path.join(root, "firebase/functions"), encoding: "utf8" },
        )
        const message = JSON.parse(rendered.trim().split("\n").pop())
        assert.equal(message.subject, "Pickup logged on Call Lane")
        assert.match(message.text, /Imani logged 3 parcels on Call Lane/)
        assert.ok(renderEmails(root).includes("purchaseReceipt"))
    })

    test("a later kernel that changed a seed's bytes would never overwrite an app's copy", () => {
        // Drifted app copy + changed upstream bytes = handed to the agent, never replaced.
        assert.equal(
            classify({ oldHash: "seed-v1", newHash: "seed-v2", customerHash: "apps-own" }),
            "conflict",
        )
        // Unchanged upstream bytes = not a candidate at all (refresh() skips equal hashes).
        assert.equal(classify({ oldHash: undefined, newHash: "seed", customerHash: undefined }), "add")
    })
})

/** Relative imports in the delivered web tests that point at a file the project does not have. */
function unresolvedTestImports(root) {
    const missing = []
    const walk = (dir) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name)
            if (entry.isDirectory()) walk(full)
            else if (/\.(ts|tsx|mjs|js)$/.test(entry.name)) {
                for (const [, spec] of readFileSync(full, "utf8").matchAll(/from "(\.\.?\/[^"]+)"/g)) {
                    const base = path.resolve(path.dirname(full), spec)
                    const found = ["", ".ts", ".tsx", ".js", ".mjs", "/index.ts", "/index.tsx"].some((ext) =>
                        existsSync(base + ext),
                    )
                    if (!found) missing.push(`${path.relative(root, full)} -> ${spec}`)
                }
            }
        }
    }
    walk(path.join(root, "web/app/tests"))
    return missing
}

describe("kernel upgrade from the last v12 kernel (kernel train 1: v13)", () => {
    test("untouched: refreshed without conflicts, it builds, every email renders, the delivered tests resolve", (t) => {
        if (!availableV12) return t.skip(`kernel ${V12_REF} is not reachable (set KERNEL_UPGRADE_BASE_V12)`)
        const root = v12Project()
        made.push(root)
        const decisions = refresh(root)
        const conflicts = conflictsBeyondRouteRegistry(decisions)
        assert.deepEqual(conflicts, [], "an untouched v12 project refreshes without conflicts")
        // Test sessions: the migration and the app's persona seed arrive.
        assert.equal(
            decisions["firebase/functions/migrations/20261202T120000__add_user_is_test_persona.sql"],
            "add",
        )
        assert.equal(decisions["firebase/functions/src/Services/Identity/TestPersonaSeed.ts"], "add")
        // Upgrade-only (v18 continuable jobs): the job_runs migration is not
        // delivered by a refresh, so the project's older src/Data/ stays in
        // step with its schema; the jobs service it does get detects that.
        assert.equal(decisions[`firebase/functions/migrations/${CONTINUATIONS_MIGRATION}`], undefined)
        assert.ok(!existsSync(path.join(root, "firebase/functions/migrations", CONTINUATIONS_MIGRATION)))
        // Upgrade-only (v19 LiveMap): Leaflet is in the app-owned web/app/package.json and
        // package-lock.json, so the web map arrives only with the upgrade that brings them.
        for (const file of LIVE_MAP_WEB)
            assert.equal(decisions[file], undefined, `${file} waits for the upgrade`)
        // The CSS diet's design-system half arrives (index.html stays the app's).
        assert.ok(existsSync(path.join(root, "web/design-system/src/theme/googleFonts.ts")))
        prebuild(root)
        const backend = typecheck(path.join(root, "firebase/functions"))
        assert.ok(backend.ok, backend.output)
        const web = typecheck(path.join(root, "web/app"))
        assert.ok(web.ok, web.output)
        const ids = renderEmails(root)
        assert.ok(ids.includes("auth-magicLink") && ids.includes("purchaseReceipt"), ids.join(", "))
        // The delivered (pinned) tests only import what the refresh delivers
        // (the stale-chunk runtime lives in the design system, not Config/).
        assert.deepEqual(unresolvedTestImports(root), [])
    })

    test("a project's own icons, brand and first page are never replaced by the neutral defaults", (t) => {
        if (!availableV12) return t.skip(`kernel ${V12_REF} is not reachable (set KERNEL_UPGRADE_BASE_V12)`)
        const root = v12Project()
        made.push(root)
        const own = {
            "web/app/public/favicon.ico": Buffer.from("parcelhop-ico"),
            "web/app/public/favicon-32x32.png": Buffer.from("parcelhop-32"),
            "web/app/public/apple-touch-icon.png": Buffer.from("parcelhop-180"),
            "web/app/public/brand/icon.png": Buffer.from("parcelhop-icon"),
        }
        for (const [file, bytes] of Object.entries(own)) writeFileSync(path.join(root, file), bytes)
        const blank = path.join(root, "web/app/src/View/Blank/BlankPage.tsx")
        const ownBlank = readFileSync(blank, "utf8").replace(/\n$/, "\n// Parcelhop's first page.\n")
        writeFileSync(blank, ownBlank)
        const decisions = refresh(root)
        for (const [file, bytes] of Object.entries(own)) {
            assert.equal(decisions[file], undefined, `${file} is not a kernel surface`)
            assert.ok(readFileSync(path.join(root, file)).equals(bytes), `${file} kept`)
        }
        // The edited first page goes to an agent; it is never overwritten.
        assert.equal(decisions["web/app/src/View/Blank/BlankPage.tsx"], "conflict")
        assert.equal(readFileSync(blank, "utf8"), ownBlank)
    })
})

/**
 * A kernel refresh on its own (no upgrade) leaves a project that builds:
 * the platform merges a mechanical refresh at once, so whatever it lands
 * must type-check against the project's older files outside the surfaces.
 */
function assertRefreshBuilds(root) {
    prebuild(root)
    const backend = typecheck(path.join(root, "firebase/functions"))
    assert.ok(backend.ok, `backend after refresh only:\n${backend.output}`)
    const web = typecheck(path.join(root, "web/app"))
    assert.ok(web.ok, `web app after refresh only:\n${web.output}`)
}

/** A probe the project builds and runs: type checks, capability check, emails, and a browser live ticket. */
function assertBuildsWithLive(root, label) {
    prebuild(root)
    const backend = typecheck(path.join(root, "firebase/functions"))
    assert.ok(backend.ok, backend.output)
    const web = typecheck(path.join(root, "web/app"))
    assert.ok(web.ok, web.output)
    const capabilities = capabilityCheck(root)
    assert.ok(capabilities.ok, capabilities.output)
    assert.deepEqual(kernelWiringWarnings(root), [], `${label}: the kernel wiring is in place`)
    const ids = renderEmails(root)
    assert.ok(ids.includes("passwordChanged") && ids.includes("purchaseReceipt"), ids.join(", "))
    // A browser page's ticket is bound to its origin (a native ticket,
    // origin null, is one no browser can open).
    const claims = browserLiveTicket(root)
    assert.equal(claims.o, LIVE_PROBE_ORIGIN)
    assert.deepEqual(claims.t, ["fills:u:user_probe"])
}

function assertUpgradedFiles(root) {
    assert.equal(contractVersion(root), 19)
    // Contract v19: LiveMap (docs/live.md) and the Leaflet dependency it needs ride the upgrade.
    for (const file of LIVE_MAP_WEB)
        assert.ok(existsSync(path.join(root, file)), `${file} arrives with the upgrade`)
    assert.match(readFileSync(path.join(root, "web/app/package.json"), "utf8"), /"leaflet": /)
    const envNames = JSON.parse(readFileSync(path.join(root, "env.manifest.json"), "utf8")).vars.map(
        (variable) => variable.name,
    )
    for (const name of ["LIVE_URL", "LIVE_PUBLISH_KEY", "LIVE_TICKET_KEY", "WORKER_MODE"]) {
        assert.ok(envNames.includes(name), `env.manifest.json declares ${name}`)
    }
    // Contract v15: the background worker's function rides the upgrade (docs/worker.md).
    const index = readFileSync(path.join(root, "firebase/functions/src/index.ts"), "utf8")
    assert.match(index, /export const worker__request__api = lazyOnRequest\(/, "index.ts exports the worker")
    assert.match(
        readFileSync(path.join(root, "firebase/functions/src/CloudFunctions/Worker.ts"), "utf8"),
        /Services\/Worker\/WorkerHttpApi\.js/,
        "CloudFunctions/Worker.ts re-exports the kernel's worker API",
    )
    assert.ok(
        existsSync(path.join(root, "firebase/functions/src/Services/Worker/WorkerTasks.ts")),
        "the worker seed is there",
    )
    // Contract v18: continuable jobs need the jobs function's long timeout,
    // and the drift check needs Data/ to re-export the moved job_runs table.
    assert.match(index, /jobs__request__api = lazyOnRequest\(\s*\{ cors: true, timeoutSeconds: 540 \}/)
    assert.match(
        readFileSync(path.join(root, "firebase/functions/src/Data/Jobs/JobRun.ts"), "utf8"),
        /Services\/Jobs\/JobRunsTable\.js/,
        "Data/Jobs/JobRun.ts re-exports the kernel's job_runs table",
    )
    assert.ok(
        existsSync(path.join(root, "firebase/functions/src/Services/Jobs/ContinuableJobs.ts")),
        "the continuable jobs seed is there",
    )
    assert.ok(
        existsSync(path.join(root, "firebase/functions/migrations", CONTINUATIONS_MIGRATION)),
        "the upgrade-only job_runs migration arrives with the upgrade",
    )
    // Contract v17: the mail function (signed mail events: bounces, complaints) rides the upgrade.
    assert.match(
        index,
        /export const mail__request__api = lazyOnRequest\(/,
        "index.ts exports the mail function",
    )
    assert.match(
        readFileSync(path.join(root, "firebase/functions/src/CloudFunctions/Mail.ts"), "utf8"),
        /Services\/Mail\/MailEventsHttpApi\.js/,
        "CloudFunctions/Mail.ts re-exports the kernel's mail events API",
    )
    assert.ok(
        existsSync(path.join(root, "firebase/functions/src/Services/Mail/AppMailDeliveryHandlers.ts")),
        "the mail delivery handlers seed is there",
    )
    assert.ok(
        existsSync(path.join(root, "firebase/functions/src/Data/KernelTables/MailDelivery.ts")),
        "the kernel tables' drift-check re-export is there",
    )
    // Contract v16: the native live clients are refresh-managed surfaces, so
    // they arrive even though these trees leave out ios/ and android/ (the
    // app-owned liveTicket wiring that rides the upgrade lives there).
    for (const [file, pattern] of [
        ["ios/App/Live/LiveClient.swift", /actor LiveClient/],
        ["android/app/src/main/kotlin/com/baseapp/android/live/LiveClient.kt", /class LiveClient/],
    ]) {
        const at = path.join(root, file)
        assert.ok(existsSync(at), `${file} arrives with the refresh`)
        assert.match(readFileSync(at, "utf8"), pattern, file)
    }
}

/** The kernel Tradedesk refreshed to in the acceptance (main after #57 and #58, contract v13). */
const LIVE_V13_REF = process.env.KERNEL_UPGRADE_LIVE_V13 ?? "3873416391492837267704f4d521e769d793451f"

describe("kernel upgrade to contract v14+ (live updates, and from v15 the worker, ride the upgrade)", () => {
    test("a v12 project, refreshed then upgraded, then adding live updates: builds, passes its checks, gets browser live tickets", (t) => {
        if (!availableV12) return t.skip(`kernel ${V12_REF} is not reachable`)
        const root = projectAt(V12_REF)
        made.push(root)
        starterRepo(root)
        const decisions = refresh(root)
        assert.deepEqual(
            conflictsBeyondRouteRegistry(decisions),
            [],
            "an untouched v12 project refreshes without conflicts",
        )
        assert.ok(
            contractVersion(root) < 14,
            "a refresh never moves the contract, so kernel status names an upgrade",
        )
        assert.equal(
            decisions["firebase/functions/src/Data/KernelTables/MailDelivery.ts"],
            "add",
            "a refresh delivers the kernel tables' drift-check re-export with their migration",
        )
        commitAll(root, "kernel refresh")
        assert.deepEqual(upgrade(root), [], "an untouched project upgrades without conflicts")
        assertUpgradedFiles(root)
        addLiveUpdates(root)
        assertBuildsWithLive(root, "v12")
    })

    test("an untouched v13 project, refreshed only (no upgrade): it builds", (t) => {
        if (!availableV13) return t.skip(`kernel ${V13_REF} is not reachable`)
        const root = projectAt(V13_REF)
        made.push(root)
        const decisions = refresh(root)
        assert.deepEqual(
            conflictsBeyondRouteRegistry(decisions),
            [],
            "an untouched v13 project refreshes without conflicts",
        )
        // Its hand-listed samples (contract v13) would miss the newer
        // templates; the refresh swaps the unedited copy for the re-export.
        assert.equal(decisions["firebase/functions/test/Mail/EmailSamples.ts"], "replace")
        assertRefreshBuilds(root)
    })

    test("a project made from the first live kernel (v13, samples listing the token and password emails), refreshed only: it builds", (t) => {
        if (!reachable(LIVE_V13_REF)) return t.skip(`kernel ${LIVE_V13_REF} is not reachable`)
        const root = projectAt(LIVE_V13_REF)
        made.push(root)
        const decisions = refresh(root)
        assert.deepEqual(conflictsBeyondRouteRegistry(decisions), [])
        assert.equal(decisions["firebase/functions/test/Mail/EmailSamples.ts"], "replace")
        assertRefreshBuilds(root)
    })

    test("a project that edited its pre-v14 test/Mail/EmailSamples.ts gets a conflict, never an overwrite", (t) => {
        if (!availableV13) return t.skip(`kernel ${V13_REF} is not reachable`)
        const root = projectAt(V13_REF)
        made.push(root)
        const samples = path.join(root, "firebase/functions/test/Mail/EmailSamples.ts")
        const edited = `${readFileSync(samples, "utf8")}// The app's own note.\n`
        writeFileSync(samples, edited)
        const decisions = refresh(root)
        assert.equal(decisions["firebase/functions/test/Mail/EmailSamples.ts"], "conflict")
        assert.equal(readFileSync(samples, "utf8"), edited)
    })

    test("Tradedesk's path: a v13 project refreshed to the first live kernel, live topics added, then refreshed and upgraded", (t) => {
        if (!availableV13 || !reachable(LIVE_V13_REF))
            return t.skip(`kernel ${V13_REF} or ${LIVE_V13_REF} is not reachable`)
        const root = projectAt(V13_REF)
        made.push(root)
        starterRepo(root)
        // The acceptance's refresh, to the kernel of #57/#58 (still v13).
        const older = kernelAt(LIVE_V13_REF)
        made.push(older)
        const first = refresh(root, older)
        assert.deepEqual(
            Object.entries(first).filter(([, decision]) => decision === "conflict"),
            [],
        )
        // The app declares its topics in the seed the refresh added, and publishes.
        addLiveUpdates(root)
        commitAll(root, "refresh to the first live kernel; live topics")
        // `spaceboy kernel refresh` to this kernel first (the changelog's order)...
        const second = refresh(root)
        assert.deepEqual(conflictsBeyondRouteRegistry(second), [])
        assert.ok(contractVersion(root) < 14)
        // F2: what the refresh alone lands must build, before any upgrade
        // (the platform merges a mechanical refresh straight away).
        assertRefreshBuilds(root)
        commitAll(root, "kernel refresh")
        // ...then `spaceboy kernel upgrade`. The starter (BASE) had no
        // LiveTopics.ts and both sides added one: git's add/add conflict on a
        // seed file. The changelog says keep yours; nothing else conflicts.
        const conflicts = upgrade(root)
        const seedFiles = Object.keys(seeds)
        assert.deepEqual(conflicts, ["firebase/functions/src/Services/Live/LiveTopics.ts"])
        assert.ok(
            conflicts.every((file) => seedFiles.includes(file)),
            "only seed files conflict",
        )
        keepOursAndCommit(root, conflicts)
        assert.match(
            readFileSync(path.join(root, "firebase/functions/src/Services/Live/LiveTopics.ts"), "utf8"),
            /fills: liveTopic\.ownData\(\)/,
            "the app's topics are kept",
        )
        assertUpgradedFiles(root)
        assertBuildsWithLive(root, "v13")

        // The wiring check names what a project that kept its own copies must change.
        const server = path.join(root, "firebase/functions/src/Graphql/GraphqlServer.ts")
        writeFileSync(server, readFileSync(server, "utf8").replace("{ headers: req.headers }", "{}"))
        writeFileSync(path.join(root, "firebase/functions/src/CloudFunctions/Auth.ts"), "export {}\n")
        const warnings = kernelWiringWarnings(root)
        assert.equal(warnings.length, 2, warnings.join("\n"))
        assert.match(warnings.join("\n"), /GraphqlServer\.ts does not pass the request's headers/)
        assert.match(warnings.join("\n"), /CloudFunctions\/Auth\.ts is not a re-export/)
    })

    test("the capability check knows LIVE and rides kernel refreshes", () => {
        const manifest = JSON.parse(
            readFileSync(path.join(repoRoot, "scripts/capabilities/.pristine-manifest.json"), "utf8"),
        )
        assert.ok(manifest["verify-capability-declarations.mjs"], "the check is in a refresh-managed surface")
        assert.ok(manifest["kernel-wiring.mjs"], "the wiring check is in a refresh-managed surface")
        const declared = capabilityCheck(repoRoot)
        assert.ok(declared.ok, declared.output)
        assert.deepEqual(kernelWiringWarnings(repoRoot), [])
    })
})
