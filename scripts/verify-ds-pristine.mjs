// Verifies the kernel's pristine surfaces — the trees the platform may
// mechanically refresh inside customer repos — are byte-identical to the
// manifest committed inside each surface (.pristine-manifest.json).
//
// Why: project customization happens through the kernel's documents
// (repobot.theme.json, repobot.landing.json), component props, or ejected
// copies in web/app/src/Theme/overrides/ — never by editing these trees. A
// pristine surface is what lets the platform land kernel updates in customer
// repos automatically without clobbering local customization; drifted files
// route to an agent for a manual merge instead.
//
// Two enforcement tiers:
//   - The visual surfaces (design system, landing renderer, site pages) are
//     verified EVERYWHERE — kernel and composed repos alike — because they
//     are never legitimately edited in place.
//   - The backend surfaces (packs, migrations, functions services/wrappers/
//     resolvers, GraphQL domain SDL, web/core) are verified only in the
//     kernel checkout, where the manifest must stay current with the tree.
//     In composed repos agents legitimately add and customize backend code;
//     that drift is the kernel-refresh classifier's business (routed to an
//     agent at refresh time), not a check-gate failure here. A composed repo
//     is recognized by the .repobot-template-ref stamp the publish path
//     writes; a kernel checkout never carries one.
//
// Usage:
//   node scripts/verify-ds-pristine.mjs           # verify (exit 1 on drift)
//   node scripts/verify-ds-pristine.mjs --write   # regenerate the manifests
//                                                 # (kernel changes only)

import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { entryHash, isUpgradeOnly } from "./lib/pristine-manifest.mjs"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

// Every pristine surface the kernel declares. The platform does NOT mirror
// this list: its kernel-refresh service discovers surfaces from the
// manifests the template repo ships, so committing a manifest here IS the
// declaration — a new surface refreshes with no platform change. (The
// platform keeps only optional metadata per directory: human labels, and
// the append-only rule for migrations.)
// `enforce: "kernel-only"` marks the backend surfaces described above.
const SURFACES = [
    {
        dir: "web/design-system",
        customizeHint:
            "Customize through repobot.theme.json, component props, or ejected copies in " +
            "web/app/src/Theme/overrides/.",
    },
    {
        dir: "web/app/src/View/Landing",
        // The exemplar's content file is authored copy, not machinery — the
        // one file in this tree a project may legitimately rewrite.
        excludeFiles: ["landing.ts"],
        customizeHint:
            "Customize through repobot.landing.json (sections, variants, text overrides) — " +
            "the renderer and resolver are kernel-owned.",
    },
    {
        dir: "web/app/src/View/Site",
        customizeHint:
            "Customize through repobot.project.json page entries (inline landing configs, " +
            "section overrides) — the shared builders are kernel-owned (see AGENTS.md).",
    },
    {
        // The route registry (docs/web-app.md): App.tsx renders every entry of
        // Config/Router.ts, which spreads the kernel's pages from
        // Config/kernelRoutes.tsx. Router.ts is a seed file: the app owns it
        // (`spaceboy add page` writes it). An older project's App.tsx and
        // Router.ts conflict once, so its refresh agent moves its own
        // <Route>s into registry entries (docs/kernel-changelog.md).
        dir: "web/app/src",
        includeFiles: ["App.tsx", "Config/kernelRoutes.tsx", "Config/Router.ts"],
        customizeHint:
            "App.tsx renders the route registry and kernelRoutes.tsx holds the kernel's pages; add or " +
            "replace pages in web/app/src/Config/Router.ts (`spaceboy add page`).",
    },
    {
        // The design checks, their tolerances and word lists: a project
        // cannot loosen a check it is gated by (scripts/design/rubric.md).
        dir: "scripts/design",
        customizeHint:
            "The design checks are kernel-owned. A check that is wrong for your product is " +
            "accepted by the owner in design/accepted.json, never edited.",
    },
    {
        // The capability declaration check (rules, signals, kernel-exempt
        // paths): rides kernel refreshes, so a new kernel capability reaches
        // a project's check with the kernel code that needs it.
        dir: "scripts/capabilities",
        enforce: "kernel-only",
        customizeHint:
            "The capability rules are kernel-owned and refresh-managed; declare what your app " +
            "uses in repobot.deploy.json rather than editing the rules.",
    },
    {
        // The scaffold commands (`spaceboy add table|job|endpoint|env|migration`)
        // and the migration-name check: they generate code for this kernel's
        // seams, so they ride kernel refreshes with the code they target.
        dir: "scripts/scaffold",
        enforce: "kernel-only",
        customizeHint:
            "The scaffold generators are kernel-owned and refresh-managed; edit the code they " +
            "generated in your project, never the generators or their templates.",
    },
    {
        dir: "web/app/tests",
        enforce: "kernel-only",
        customizeHint:
            "Template-shipped tests are kernel-owned and refresh-managed; in projects, " +
            "add NEW test files for app behavior and let refresh conflict on edits to " +
            "kernel-shipped tests.",
    },
    {
        dir: "packs",
        enforce: "kernel-only",
        // active.json is per-repo state, not kernel content: compose-pack.sh
        // stamps it per template, the platform's template flip rewrites it,
        // and the kernel's own dev:pack switch does too.
        excludeFiles: ["active.json"],
        customizeHint:
            "Packs are kernel-owned feature definitions; customize the composed app " +
            "(root documents, views), never the pack sources.",
    },
    {
        // Re-exports of kernel-owned tables (modelled in Services/), so a
        // refresh delivers them with their migration and the project's
        // drift check sees them without waiting for `kernel upgrade`.
        dir: "firebase/functions/src/Data/KernelTables",
        enforce: "kernel-only",
        customizeHint: "Kernel-owned table re-exports; model your own tables in another src/Data/ directory.",
    },
    {
        dir: "firebase/functions/migrations",
        enforce: "kernel-only",
        // Upgrade-only migrations are listed with { sha256, upgradeOnly: true }
        // (scripts/lib/pristine-manifest.mjs): a kernel refresh never
        // delivers them, `spaceboy kernel upgrade` does, and the platform
        // still trusts them as the kernel's. Mark one by hand in the
        // manifest; --write keeps the marker (docs/kernels.md).
        customizeHint:
            "Never edit an existing migration — databases already ran it. Add a new " +
            ".sql file instead (see firebase/functions/scripts/migrate.ts).",
    },
    {
        dir: "firebase/functions/src/Services",
        enforce: "kernel-only",
        // Mail/AppMailTemplates.ts (the app's emails) and
        // Mail/EmailBrand.generated.ts (generated per app by codegen:emails)
        // are seed files: listed, frozen, the app's from then on
        // (kernel-seed-files.json). Not excluded: dropping a path from the
        // manifest makes the platform's refresh tell the agent to DELETE a
        // project's unmodified copy, which would break its build.
        customizeHint:
            "Kernel service modules are refresh-managed; app features belong in new " +
            "domain directories, and documented customization points (AI prompts, shop " +
            "catalog) show up as refresh conflicts an agent reconciles.",
    },
    {
        dir: "firebase/functions/src/DependencyWrappers",
        enforce: "kernel-only",
        customizeHint:
            "Dependency wrappers are kernel-owned plumbing; add new wrappers for new " +
            "integrations rather than editing the shipped ones.",
    },
    {
        dir: "firebase/functions/src/Graphql/Resolvers",
        enforce: "kernel-only",
        customizeHint:
            "Kernel resolver modules are refresh-managed; new domains get their own " +
            "resolver directories, registered in src/Graphql/GraphqlResolvers.ts (a seam " +
            "file agents own).",
    },
    {
        dir: "Graphql/Core",
        enforce: "kernel-only",
        // Schema.gql is the seam file: agents extend it with their own domain
        // includes, so it can never be pristine-managed.
        excludeFiles: ["Schema.gql"],
        customizeHint:
            "Kernel domain SDL is refresh-managed; new domains get their own .gql " +
            "files, included from Schema.gql (the seam file agents own).",
    },
    {
        dir: "web/app/src/Live",
        enforce: "kernel-only",
        customizeHint:
            "useLive binds the live client in web/core to the app; follow topics from your " +
            "own components by calling useLive, never by editing this tree (spaceboy api live).",
    },
    {
        // The native live clients (docs/live.md): LiveClient, the SSE parser
        // and the SwiftUI / Compose helpers. They reference no app-owned or
        // generated code, so a refresh compiles in any project; the
        // `liveTicket` operation and its wiring are app-owned and arrive
        // with `spaceboy kernel upgrade` (contract v16). Until then the
        // shared client has no ticket provider and stays inert.
        dir: "ios/App/Live",
        enforce: "kernel-only",
        customizeHint:
            "The iOS live client is kernel-owned; follow topics from your own views with " +
            ".live(...) or LiveClient.shared.follow(...), never by editing this tree (spaceboy api live).",
    },
    {
        dir: "android/app/src/main/kotlin/com/baseapp/android/live",
        enforce: "kernel-only",
        customizeHint:
            "The Android live client is kernel-owned; follow topics from your own screens with " +
            "LiveEffect(...) or LiveClient.shared.follow(...), never by editing this tree (spaceboy api live).",
    },
    {
        // LiveMap's osmdroid half: compiled only when the app calls LiveMap
        // (app/build.gradle.kts, mapEnabled), so a refresh is safe in any project.
        dir: "android/app/src/map/kotlin/com/baseapp/android/live",
        enforce: "kernel-only",
        customizeHint:
            "LiveMap is kernel-owned; pass it markers from your own screens, never edit this tree " +
            "(spaceboy api live map).",
    },
    {
        // The phone client for the project's own /api routes and the one
        // HttpTransport.send every phone request goes through
        // (docs/kernel-changelog.md). They depend only on the platform SDK,
        // OkHttp and kotlinx.serialization (a token provider and an origin
        // are passed in), so a refresh compiles in any project; the `api`
        // wiring is app-owned and arrives with `spaceboy kernel upgrade`.
        // These trees move into the Spaceboy kit unchanged.
        dir: "ios/App/Api",
        enforce: "kernel-only",
        customizeHint:
            "The phone API client is kernel-owned; call your routes with api.get/post(...) " +
            "from your own code, never by editing this tree (spaceboy api routing).",
    },
    {
        dir: "android/app/src/main/kotlin/com/baseapp/android/api",
        enforce: "kernel-only",
        customizeHint:
            "The phone API client is kernel-owned; call your routes with api.get/post(...) " +
            "from your own code, never by editing this tree (spaceboy api routing).",
    },
    {
        // The screen registry (docs/shell.md): the signed-in shell
        // (KernelShellView) renders every AppScreen in AppNav, and AppNav is
        // a seed file the app owns (`spaceboy add screen` writes it). A
        // refresh adds AppNav and AppScreen to an older project, which keeps
        // building on its own shell until its edited KernelShellView is
        // merged (docs/kernel-changelog.md); an unedited one is replaced
        // (.pristine-history.json). The iOS manifest sits in ios/, outside
        // the App target's synchronized folder: a second .pristine-manifest.json
        // inside it is a second bundle resource of that name, and the build fails.
        dir: "ios",
        enforce: "kernel-only",
        includeFiles: [
            "App/AppNav.swift",
            "App/View/Navigation/AppScreen.swift",
            "App/View/Navigation/KernelShellView.swift",
        ],
        customizeHint:
            "KernelShellView renders the screen registry; add or replace screens in ios/App/AppNav.swift " +
            "(`spaceboy add screen`), never in the shell.",
    },
    {
        dir: "android/app/src/main/kotlin/com/baseapp/android",
        enforce: "kernel-only",
        includeFiles: ["AppNav.kt", "view/navigation/AppScreen.kt", "view/navigation/KernelShellView.kt"],
        customizeHint:
            "KernelShellView renders the screen registry; add or replace screens in " +
            "android/app/src/main/kotlin/com/baseapp/android/AppNav.kt (`spaceboy add screen`), never in the shell.",
    },
    {
        // One file: test/Mail/EmailSamples.ts, the samples' home before
        // contract v14 (now a re-export of Services/Mail/MailSamples.ts).
        // An older project's copy lists every template key by hand, so a
        // refresh that adds a kernel template broke its type check; as a
        // surface, the refresh replaces a copy the project never edited
        // (its bytes are in .pristine-history.json) and hands an edited
        // one to an agent. The rest of test/ stays the app's.
        dir: "firebase/functions/test/Mail",
        enforce: "kernel-only",
        includeFiles: ["EmailSamples.ts"],
        customizeHint:
            "test/Mail/EmailSamples.ts is a kernel-owned re-export; give your own templates " +
            "samples in Services/Mail/AppMailTemplates.ts (appMailSamples).",
    },
    {
        dir: "web/core",
        enforce: "kernel-only",
        customizeHint:
            "web/core is the kernel's transport library; app code customizes web/app, " +
            "never web/core internals.",
    },
]

// Every view tree under web/app/src/View is kernel-authored — app chrome and
// pack views alike — and View/Site's packShell.ts statically imports each
// pack's shell. A pack's view directory that is NOT a surface cannot ride a
// kernel refresh, so stale projects received a refreshed packShell.ts
// importing directories they don't have and their preview build broke (the
// View/Estate incident). Enumerate the directories instead of hand-listing
// them: a pack added tomorrow is a surface tomorrow, with no list to forget.
// Kernel-only enforcement — in composed repos agents legitimately restyle
// views; that drift is the refresh classifier's business (routed to an
// agent), not a check-gate failure.
const VIEW_ROOT = "web/app/src/View"
{
    const declared = new Set(SURFACES.map((surface) => surface.dir))
    const viewEntries = readdirSync(path.join(repoRoot, VIEW_ROOT), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
    for (const name of viewEntries) {
        const dir = `${VIEW_ROOT}/${name}`
        if (declared.has(dir)) continue
        SURFACES.push({
            dir,
            enforce: "kernel-only",
            customizeHint:
                "View trees are kernel-shipped; in a project, restyling them is agent " +
                "work that the kernel refresh reconciles — in the kernel, refresh the " +
                "manifest with --write after intentional changes.",
        })
    }
}

const MANIFEST_NAME = ".pristine-manifest.json"
const HISTORY_NAME = ".pristine-history.json"
const EXCLUDED_DIRS = new Set(["node_modules", "storybook-static", "dist"])
// The kernel-refresh stamp is written by the platform into customer repos and
// never exists in the kernel itself; excluded so a refreshed customer tree
// can still verify pristine against the same manifest.
// .pinned-tests.json is the pinned-tests script's own bookkeeping: hashing
// it here while that script hashes this manifest made the two --write
// scripts chase each other forever (no fixpoint after any test change).
// .pristine-history.json lists earlier kernel bytes of a surface's files,
// for projects that predate the surface's manifest (the platform's refresh
// treats a copy matching one as unedited); it is not a kernel file itself.
const EXCLUDED_FILES = new Set([MANIFEST_NAME, HISTORY_NAME, ".kernel-refresh-ref", ".pinned-tests.json"])

function* walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
            if (!EXCLUDED_DIRS.has(entry.name)) yield* walk(path.join(dir, entry.name))
        } else if (!EXCLUDED_FILES.has(entry.name)) {
            yield path.join(dir, entry.name)
        }
    }
}

function computeHashes(surface) {
    const surfaceDir = path.join(repoRoot, surface.dir)
    const excluded = new Set(surface.excludeFiles ?? [])
    // A surface that is one or a few files of an app-owned directory.
    const included = surface.includeFiles === undefined ? undefined : new Set(surface.includeFiles)
    const hashes = {}
    for (const filePath of walk(surfaceDir)) {
        const relativePath = path.relative(surfaceDir, filePath).split(path.sep).join("/")
        if (excluded.has(relativePath)) continue
        if (included !== undefined && !included.has(relativePath)) continue
        hashes[relativePath] = createHash("sha256").update(readFileSync(filePath)).digest("hex")
    }
    return Object.fromEntries(Object.entries(hashes).sort(([a], [b]) => a.localeCompare(b)))
}

// Seed files (kernel-seed-files.json): app-owned starter files the kernel
// imports. They ARE in their surface's manifest, with bytes frozen across
// kernel versions, so the platform's refresh (which only looks at paths
// whose manifest hash changed) adds one to a project that lacks it and then
// never touches it again. In the kernel their bytes must equal the frozen
// hash; in a composed repo they are the app's, so drift is not checked.
const seedFiles = JSON.parse(
    readFileSync(path.join(repoRoot, "scripts", "kernel-seed-files.json"), "utf8"),
).files
const seedRelative = (surface) =>
    new Set(
        Object.keys(seedFiles)
            .filter((file) => file.startsWith(`${surface.dir}/`))
            .map((file) => file.slice(surface.dir.length + 1)),
    )

const write = process.argv.includes("--write")
let failed = false

// Composed repos (published templates, customer projects) carry the
// .repobot-template-ref stamp the publish path writes; a kernel checkout
// never does. Kernel-only surfaces are skipped entirely there — verifying
// them would flag legitimate app work, and --write there would corrupt the
// manifest the refresh classifier trusts (claiming customized files are
// pristine, which would let a refresh clobber them).
const isComposedRepo = existsSync(path.join(repoRoot, ".repobot-template-ref"))

for (const surface of SURFACES) {
    if (isComposedRepo && surface.enforce === "kernel-only") continue
    const manifestPath = path.join(repoRoot, surface.dir, MANIFEST_NAME)
    const current = computeHashes(surface)

    if (write) {
        // The upgrade-only marker lives only in the manifest: keep it.
        let previous = {}
        try {
            previous = JSON.parse(readFileSync(manifestPath, "utf8"))
        } catch {}
        const entries = Object.fromEntries(
            Object.entries(current).map(([relativePath, sha256]) => [
                relativePath,
                isUpgradeOnly(previous[relativePath]) ? { sha256, upgradeOnly: true } : sha256,
            ]),
        )
        writeFileSync(manifestPath, JSON.stringify(entries, null, 4) + "\n")
        console.log(
            `Wrote ${Object.keys(current).length} file hashes to ` +
                `${path.relative(repoRoot, manifestPath)}.`,
        )
        continue
    }

    let manifest
    try {
        manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
    } catch {
        console.error(
            `Missing or unreadable ${surface.dir}/${MANIFEST_NAME} — run ` +
                "`node scripts/verify-ds-pristine.mjs --write` in the kernel to create it.",
        )
        failed = true
        continue
    }

    const seeds = seedRelative(surface)
    if (!isComposedRepo) {
        for (const relativePath of seeds) {
            const frozen = seedFiles[`${surface.dir}/${relativePath}`]
            if (current[relativePath] !== frozen) {
                console.error(
                    `${surface.dir}/${relativePath} is a seed file (scripts/kernel-seed-files.json): its bytes are ` +
                        "frozen so a kernel refresh never overwrites an app's copy. Restore it; ship new behaviour in kernel files.",
                )
                failed = true
            }
        }
    }
    const historyPath = path.join(repoRoot, surface.dir, HISTORY_NAME)
    if (!isComposedRepo && existsSync(historyPath)) {
        // Earlier bytes only: a listed path must be a file of the surface,
        // never with its current hash (that would mark the file stale).
        const history = JSON.parse(readFileSync(historyPath, "utf8"))
        for (const [relativePath, hashes] of Object.entries(history)) {
            if (
                current[relativePath] === undefined ||
                !Array.isArray(hashes) ||
                hashes.includes(current[relativePath])
            ) {
                console.error(
                    `${surface.dir}/${HISTORY_NAME}: "${relativePath}" must be a file of the surface, ` +
                        "listed with its earlier kernel hashes only.",
                )
                failed = true
            }
        }
    }
    const drifted = []
    for (const [relativePath, entry] of Object.entries(manifest)) {
        if (isComposedRepo && seeds.has(relativePath)) continue
        if (current[relativePath] === undefined) drifted.push(`deleted:  ${relativePath}`)
        else if (current[relativePath] !== entryHash(entry)) drifted.push(`modified: ${relativePath}`)
    }
    for (const relativePath of Object.keys(current)) {
        if (isComposedRepo && seeds.has(relativePath)) continue
        if (manifest[relativePath] === undefined) drifted.push(`added:    ${relativePath}`)
    }

    if (drifted.length > 0) {
        console.error(`${surface.dir}/ has drifted from the pristine manifest:\n`)
        for (const entry of drifted) console.error(`  ${entry}`)
        console.error(
            `\n${surface.customizeHint} If this is an intentional kernel change, ` +
                "refresh the manifest with --write.",
        )
        failed = true
        continue
    }

    console.log(`${surface.dir}/ is pristine (${Object.keys(current).length} files verified).`)
}

process.exit(failed ? 1 : 0)
