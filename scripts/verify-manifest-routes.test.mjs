import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { verifyManifestRoutes } from "./verify-manifest-routes.mjs"

const SCRIPT = fileURLToPath(new URL("./verify-manifest-routes.mjs", import.meta.url))
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

// The pristine kernel App.tsx is the reference for an intact dispatch.
const PRISTINE_APP = readFileSync(path.join(REPO_ROOT, "web", "app", "src", "App.tsx"), "utf8")
const PRISTINE_ROUTER = readFileSync(path.join(REPO_ROOT, "web", "app", "src", "Config", "Router.ts"), "utf8")
/** The kernel Router.ts with one more registry entry, as `spaceboy add page` writes it. */
const withEntry = (entry) => PRISTINE_ROUTER.replace("// </ia:routes>\n", `// </ia:routes>\n    ${entry}\n`)

const HOME_MANIFEST = {
    marketing: { pages: [{ id: "home", path: "/", title: "Home" }] },
}

test("no manifest home: nothing to enforce", () => {
    assert.deepEqual(
        verifyManifestRoutes({
            manifest: { marketing: { pages: [{ id: "about", path: "/about" }] } },
            appSource: "anything at all",
        }),
        { ok: true },
    )
})

test("manifest home with the pristine kernel App.tsx passes", () => {
    assert.deepEqual(verifyManifestRoutes({ manifest: HOME_MANIFEST, appSource: PRISTINE_APP }), { ok: true })
})

test("removing the SitePage dispatch is a bypass", () => {
    // The observed failure mode: an agent reroutes HomePage to a bespoke
    // component and the manifest's home config goes dead.
    const bypassed = PRISTINE_APP.replace(
        /return <SitePage pageId=\{manifestHome\.id\} \/>/,
        "return <CustomLanding />",
    )
    const result = verifyManifestRoutes({ manifest: HOME_MANIFEST, appSource: bypassed })
    assert.equal(result.ok, false)
    assert.match(result.message, /inline `landing` config/)
})

test("removing the home route itself is a bypass", () => {
    const bypassed = PRISTINE_APP.replace(
        /<Route path=\{routes\.home\.path\} element=\{<HomePage \/>\} \/>/,
        "<Route path={routes.home.path} element={<CustomLanding />} />",
    )
    const result = verifyManifestRoutes({ manifest: HOME_MANIFEST, appSource: bypassed })
    assert.equal(result.ok, false)
    assert.match(result.message, /never in route rewiring/)
})

// A designed home page (docs/design/process.md) is allowed when declared.
const CUSTOM_MANIFEST = {
    marketing: {
        pages: [
            {
                id: "home",
                path: "/",
                title: "Home",
                render: "custom",
                view: "web/app/src/View/Home/HomePage.tsx",
            },
        ],
    },
}
const HOME_ENTRY = 'home: { path: "/", page: lazy(() => import("../View/Home/HomePage")) },'
const CUSTOM_ROUTER = withEntry(HOME_ENTRY)

test("the kernel registry is intact: no own home, so the manifest home renders", () => {
    assert.deepEqual(
        verifyManifestRoutes({
            manifest: HOME_MANIFEST,
            appSource: PRISTINE_APP,
            routerSource: PRISTINE_ROUTER,
        }),
        { ok: true },
    )
})

test("a declared custom home view is the registry's home entry", () => {
    assert.deepEqual(
        verifyManifestRoutes({
            manifest: CUSTOM_MANIFEST,
            appSource: PRISTINE_APP,
            routerSource: CUSTOM_ROUTER,
            fileExists: () => true,
        }),
        { ok: true },
    )
    // Prettier may wrap the entry; it still counts.
    const wrapped = withEntry(
        'home: {\n        path: "/",\n        page: lazy(() => import("../View/Home/HomePage")),\n    },',
    )
    assert.deepEqual(
        verifyManifestRoutes({
            manifest: CUSTOM_MANIFEST,
            appSource: PRISTINE_APP,
            routerSource: wrapped,
            fileExists: () => true,
        }),
        { ok: true },
    )
})

test("a custom home must name an existing view that the registry's home renders", () => {
    const noView = { marketing: { pages: [{ id: "home", path: "/", render: "custom" }] } }
    assert.match(
        verifyManifestRoutes({ manifest: noView, appSource: PRISTINE_APP, routerSource: CUSTOM_ROUTER })
            .message,
        /"view" is missing/,
    )
    assert.match(
        verifyManifestRoutes({
            manifest: CUSTOM_MANIFEST,
            appSource: PRISTINE_APP,
            routerSource: CUSTOM_ROUTER,
            fileExists: () => false,
        }).message,
        /does not exist/,
    )
    assert.match(
        verifyManifestRoutes({
            manifest: CUSTOM_MANIFEST,
            appSource: PRISTINE_APP,
            routerSource: PRISTINE_ROUTER,
            fileExists: () => true,
        }).message,
        /no `home: \{ path: "\/", page: lazy\(\(\) => import\("\.\.\/View\/Home\/HomePage"\)\) \}` entry/,
    )
})

test("an own home page without a custom manifest home is a bypass", () => {
    const result = verifyManifestRoutes({
        manifest: HOME_MANIFEST,
        appSource: PRISTINE_APP,
        routerSource: CUSTOM_ROUTER,
        fileExists: () => true,
    })
    assert.equal(result.ok, false)
    assert.match(result.message, /gives "\/" its own page/)
})

const PRICING_MANIFEST = {
    marketing: {
        pages: [
            { id: "home", path: "/", title: "Home" },
            {
                id: "pricing",
                path: "/pricing",
                render: "custom",
                view: "web/app/src/View/Pricing/PricingPage.tsx",
            },
        ],
    },
}
const PRICING_ROUTER = withEntry(
    'pricing: { path: "/pricing", page: lazy(() => import("../View/Pricing/PricingPage")) },',
)

test("a custom page other than home needs its view and its own registry entry", () => {
    const check = (routerSource, fileExists = () => true, manifest = PRICING_MANIFEST) =>
        verifyManifestRoutes({ manifest, appSource: PRISTINE_APP, routerSource, fileExists })
    assert.deepEqual(check(PRICING_ROUTER), { ok: true })
    assert.match(check(PRICING_ROUTER, () => false).message, /does not exist/)
    assert.match(
        check(PRISTINE_ROUTER).message,
        /Router\.ts must route it: add `<name>: \{ path: "\/pricing"/,
    )
    const elsewhere = withEntry(
        'pricing: { path: "/prices", page: lazy(() => import("../View/Pricing/PricingPage")) },',
    )
    assert.match(check(elsewhere).message, /must route it/)
    const noView = { marketing: { pages: [{ id: "pricing", path: "/pricing", render: "custom" }] } }
    assert.match(check(PRICING_ROUTER, () => true, noView).message, /"view" is missing/)
})

test("CLI passes against the kernel tree (no manifest home declared)", () => {
    const stdout = execFileSync(process.execPath, [SCRIPT, REPO_ROOT], { encoding: "utf8" })
    assert.match(stdout, /OK|nothing to verify/)
})
