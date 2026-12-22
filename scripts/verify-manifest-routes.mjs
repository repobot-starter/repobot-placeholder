// Verifies the manifest home stays wired: when repobot.project.json declares
// a marketing page at "/", web/app/src/App.tsx (kernel-owned) must still
// dispatch it through the kernel (HomePage -> marketingHomePage() ->
// <SitePage pageId={manifestHome.id} />) and the route registry
// (web/app/src/Config/Router.ts) must not give "/" a page of its own.
//
// Why: the IA contract (docs/project-ia.md) makes repobot.project.json the
// source of truth for what renders at "/". An agent that reroutes "/" to a
// bespoke component leaves the manifest describing a page nobody renders —
// brief checks then pass against dead config while users see something else.
// A finished custom home lands in the manifest page's inline `landing` config
// (or its sections), or is DECLARED as a designed view: the page at "/"
// carries `"render": "custom"` and `"view": "web/app/src/View/<Page>/<Page>.tsx"`,
// the file exists, and the registry's `home` entry renders it. Any other
// custom page gets its own registry entry the same way (`spaceboy add page`).
//
// Usage:
//   node scripts/verify-manifest-routes.mjs [repoRoot]   # exit 1 on a bypass

import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

// The two anchors of the kernel's home dispatch in App.tsx. Whitespace-
// tolerant so a formatter pass doesn't trip the check; anything that removes
// or rewires either one is a bypass.
const MANIFEST_DISPATCH = /return\s*\(?\s*<SitePage\s+pageId=\{manifestHome\.id\}\s*\/>/
const HOME_ROUTE = /<Route\s+path=\{routes\.home\.path\}\s+element=\{<HomePage\s*\/>\}\s*\/>/

const ROUTER = "web/app/src/Config/Router.ts"
/** The registry's own `home` entry, when it gives "/" a page. */
const OWNED_HOME = /^\s*home:\s*\{[^}]*\bpage:/m

/**
 * Pure core, exercised directly by the test: given the parsed project
 * manifest, the App.tsx source and the Router.ts source, decide whether the
 * home contract holds. Returns { ok: true } or { ok: false, message }.
 */
export function verifyManifestRoutes({ manifest, appSource, routerSource = "", fileExists = () => false }) {
    const home = verifyHome({ manifest, appSource, routerSource, fileExists })
    if (!home.ok) {
        return home
    }
    // Any other page may be a designed view too: `"render": "custom"` plus `"view"`.
    const pages = manifest?.marketing?.pages
    for (const page of Array.isArray(pages) ? pages : []) {
        if (page && page.path !== "/" && page.render === "custom") {
            const result = verifyCustomPage(page, routerSource, fileExists)
            if (!result.ok) {
                return result
            }
        }
    }
    return { ok: true }
}

function verifyHome({ manifest, appSource, routerSource, fileExists }) {
    const pages = manifest?.marketing?.pages
    const manifestHome = Array.isArray(pages) && pages.find((page) => page && page.path === "/")
    if (!manifestHome) {
        // No manifest home: the pack's own home page owns "/" and there is
        // no contract to enforce.
        return { ok: true }
    }
    if (manifestHome.render === "custom") {
        return verifyCustomHome(manifestHome, appSource, routerSource, fileExists)
    }
    if (OWNED_HOME.test(routerSource)) {
        return {
            ok: false,
            message:
                `${ROUTER} gives "/" its own page (a \`home\` entry), but repobot.project.json's page at "/" ` +
                'is not "render": "custom", so the manifest home never renders. Put the design in that page\'s ' +
                'inline `landing` config, or declare it "render": "custom" with its "view".',
        }
    }
    if (!MANIFEST_DISPATCH.test(appSource)) {
        return {
            ok: false,
            message:
                `repobot.project.json declares a marketing page at "/" (${manifestHome.id ?? "home"}), ` +
                "but web/app/src/App.tsx no longer dispatches it " +
                "(HomePage must keep `return <SitePage pageId={manifestHome.id} />`). " +
                "The manifest is the source of truth for the home page: a custom home design " +
                "goes in that page's inline `landing` config (or its sections) in " +
                "repobot.project.json — never a route that bypasses the manifest. " +
                "Restore the kernel dispatch in App.tsx.",
        }
    }
    if (!HOME_ROUTE.test(appSource)) {
        return {
            ok: false,
            message:
                'repobot.project.json declares a marketing page at "/", but the ' +
                "`<Route path={routes.home.path} element={<HomePage />} />` route is gone from " +
                "web/app/src/App.tsx, so the manifest home never renders. " +
                "Restore the kernel home route; custom home design belongs in the manifest " +
                "page's inline `landing` config, never in route rewiring.",
        }
    }
    return { ok: true }
}

const VIEW_PATH = /^web\/app\/src\/View\/[A-Za-z0-9_\-/]+\.tsx$/

/** The view a custom page names, checked: a web/app/src/View/ .tsx file that exists. */
function checkView(view, label, fileExists) {
    if (typeof view !== "string" || !VIEW_PATH.test(view)) {
        return {
            ok: false,
            message:
                `repobot.project.json marks ${label} as "render": "custom" but its "view" is missing or ` +
                "not a web/app/src/View/<Page>/<Page>.tsx path. Name the view that renders the page.",
        }
    }
    if (!fileExists(view)) {
        return { ok: false, message: `the custom view ${view} named for ${label} does not exist.` }
    }
    return undefined
}

/** How the registry (web/app/src/Config/) imports a view. */
function registrySpecifier(view) {
    return `../${view.replace(/^web\/app\/src\//, "").replace(/\.tsx$/, "")}`
}

/** A registry entry `key: { path: "<path>", page: lazy(() => import("<specifier>")) ... }`, on one line or wrapped. */
function registryEntry(routerSource, { key, routePath, specifier }) {
    const keyPart = key === undefined ? "\\w+" : key
    const pathPart = routePath === undefined ? '[^"]*' : routePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const spec = specifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    return new RegExp(
        `^\\s*${keyPart}:\\s*\\{\\s*path:\\s*"${pathPart}",\\s*page:\\s*lazy\\(\\(\\)\\s*=>\\s*import\\(["']${spec}["']\\)`,
        "m",
    ).test(routerSource)
}

/** A designed home page declared in the manifest: the view exists, the registry's `home` renders it, "/" still routes to HomePage. */
function verifyCustomHome(manifestHome, appSource, routerSource, fileExists) {
    const viewProblem = checkView(manifestHome.view, 'the page at "/"', fileExists)
    if (viewProblem !== undefined) return viewProblem
    const specifier = registrySpecifier(manifestHome.view)
    if (!registryEntry(routerSource, { key: "home", specifier })) {
        return {
            ok: false,
            message:
                `the custom home view ${manifestHome.view} is declared in repobot.project.json but ${ROUTER} has no ` +
                `\`home: { path: "/", page: lazy(() => import("${specifier}")) }\` entry (\`spaceboy add page home --path /\` writes it).`,
        }
    }
    if (!HOME_ROUTE.test(appSource)) {
        return {
            ok: false,
            message:
                "the `<Route path={routes.home.path} element={<HomePage />} />` route is gone from web/app/src/App.tsx; " +
                "App.tsx is kernel-owned: restore it and give the registry's home entry the custom view.",
        }
    }
    return { ok: true }
}

/**
 * A designed page that is not the home: the view exists and the registry
 * routes its path to it (the kernel's manifest-driven route skips
 * `"render": "custom"` pages).
 */
function verifyCustomPage(page, routerSource, fileExists) {
    const label = `the marketing page "${page.id ?? page.path}" at "${page.path}"`
    const viewProblem = checkView(page.view, label, fileExists)
    if (viewProblem !== undefined) return viewProblem
    const specifier = registrySpecifier(page.view)
    if (!registryEntry(routerSource, { routePath: page.path, specifier })) {
        return {
            ok: false,
            message:
                `${label} is a custom view, so ${ROUTER} must route it: add ` +
                `\`<name>: { path: "${page.path}", page: lazy(() => import("${specifier}")) },\` ` +
                `(\`spaceboy add page <name> --path ${page.path}\` writes it).`,
        }
    }
    return { ok: true }
}

function main() {
    const repoRoot = process.argv[2] ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
    const manifestPath = path.join(repoRoot, "repobot.project.json")
    if (!existsSync(manifestPath)) {
        console.log("[verify-manifest-routes] no repobot.project.json; nothing to verify.")
        return
    }
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
    const appPath = path.join(repoRoot, "web", "app", "src", "App.tsx")
    const appSource = existsSync(appPath) ? readFileSync(appPath, "utf8") : ""
    const routerPath = path.join(repoRoot, ROUTER)
    const routerSource = existsSync(routerPath) ? readFileSync(routerPath, "utf8") : ""
    const result = verifyManifestRoutes({
        manifest,
        appSource,
        routerSource,
        fileExists: (relative) => existsSync(path.join(repoRoot, relative)),
    })
    if (!result.ok) {
        console.error(`[verify-manifest-routes] FAIL: ${result.message}`)
        process.exit(1)
    }
    console.log("[verify-manifest-routes] OK - the manifest home routes stay kernel-dispatched.")
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    main()
}
