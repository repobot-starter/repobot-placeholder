// `add page <name> --path /x [--signed-in]`: a web page and its one entry in
// the route registry (web/app/src/Config/Router.ts), which App.tsx renders.
// A project whose Router.ts predates the registry (no `...kernelRoutes`)
// gets the page and the line to add by hand.

import { camel, pascal, requireMatch } from "./names.mjs"
import { escapeRegExp, ScaffoldError } from "./project.mjs"

export const ROUTER_FILE = "web/app/src/Config/Router.ts"
const KERNEL_ROUTES_FILE = "web/app/src/Config/kernelRoutes.tsx"
const VIEW_DIR = "web/app/src/View"
const REGISTRY_OPEN = /export const routes = (?:defineRoutes\()?\{\n\s*\.\.\.kernelRoutes,\n/
const LAZY_IMPORT = 'import { lazy } from "react"\n'

/** Router.ts with `import { lazy } from "react"` when an entry uses lazy(), and without it when none does. */
export function withLazyImport(source) {
    const body = source.replace(LAZY_IMPORT, "")
    const code = body.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "")
    const uses = /\blazy\(/.test(code)
    if (!uses) return body
    if (source.includes(LAZY_IMPORT)) return source
    const imports = [...source.matchAll(/^import[^\n]*\n/gm)]
    const last = imports[imports.length - 1]
    const at = last === undefined ? 0 : last.index + last[0].length
    return source.slice(0, at) + LAZY_IMPORT + source.slice(at)
}

function pagePath(value) {
    const ok = typeof value === "string" && /^\/$|^(\/(:?[A-Za-z0-9._~-]+))+$/.test(value) && !/^\/(api|auth|assets)(\/|$)/.test(value)
    if (!ok) {
        throw new ScaffoldError(
            `--path ${value ?? "(missing)"} is not a page path. Expected literal or :param segments, for example ` +
                "--path /orders or --path /orders/:id; not under /api, /auth or /assets.",
            2,
        )
    }
    return value
}

function pageSource(component, route, signedIn) {
    const title = component.replace(/Page$/, "").replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    return `import { EmptyState } from "@ui"
import React from "react"

/** ${route}${signedIn ? " (signed in)" : ""}: its entry is in web/app/src/Config/Router.ts. */
export default function ${component}(): React.ReactElement {
    return <EmptyState title="${title}" description="Build this page from @ui components." />
}
`
}

export function addPage(project, name, options) {
    requireMatch(name, /^[A-Za-z][A-Za-z0-9]*(?:[-_][A-Za-z0-9]+)*$/, "Page name", "letters, digits and dashes, for example orders or order-detail")
    const route = pagePath(options.path)
    const signedIn = options.signedIn === true
    const area = pascal(name).replace(/Page$/, "") || pascal(name)
    const key = route === "/" ? "home" : camel(area)
    const component = `${area}Page`
    const file = `${VIEW_DIR}/${area}/${component}.tsx`
    const entry =
        `${key}: { path: "${route}", page: lazy(() => import("../View/${area}/${component}"))` +
        `${signedIn ? ", signedIn: true" : ""} },`

    const router = project.readRequired(ROUTER_FILE, "the page cannot be registered")
    const existing = new RegExp(`^\\s*${key}:\\s*\\{`, "m").exec(router)
    if (existing !== null && !router.includes(`"../View/${area}/${component}"`)) {
        throw new ScaffoldError(`${ROUTER_FILE} has a "${key}" entry already; pick another name.`)
    }
    const routed = new RegExp(`^\\s*\\w+: \\{\\s*path: "${escapeRegExp(route)}"`, "m")
    if (existing === null && routed.test(router)) {
        throw new ScaffoldError(`${ROUTER_FILE} routes ${route} already; pick another path.`)
    }
    // A kernel page is overridden on purpose only: "/" (the home) is the one add page replaces.
    const kernel = project.exists(KERNEL_ROUTES_FILE) ? project.read(KERNEL_ROUTES_FILE) : ""
    if (
        existing === null &&
        key !== "home" &&
        (new RegExp(`^\\s*${key}:`, "m").test(kernel) || routed.test(kernel))
    ) {
        throw new ScaffoldError(`The kernel has a page named ${key} or at ${route} (${KERNEL_ROUTES_FILE}); pick another.`)
    }

    project.create(file, pageSource(component, route, signedIn))
    const registry = REGISTRY_OPEN.exec(router)
    let manual = false
    if (existing !== null) {
        project.unchanged(ROUTER_FILE)
    } else if (registry === null) {
        manual = true
        project.note(`${ROUTER_FILE} has no page registry (an older project). Add to its routes by hand: ${entry}`)
    } else {
        // Inserted at the end of the registry: after the kernel spread and the <ia:routes> block.
        const close = router.indexOf("\n}", registry.index)
        if (close < 0) throw new ScaffoldError(`Could not find the end of routes in ${ROUTER_FILE}; add ${entry} by hand.`)
        const indent = registry[0].match(/\n(\s*)\.\.\./)[1]
        project.update(ROUTER_FILE, withLazyImport(router.slice(0, close) + `\n${indent}${entry}` + router.slice(close)))
    }

    return {
        summary: { page: file, key, path: route, signedIn, registered: !manual },
        usage: [
            `Build ${component} in ${file} from @ui components.`,
            `Link to it: <Link to={routes.${key}.path}> (routes from web/app/src/Config/Router.ts).`,
            route.includes(":") ? 'Read params: const { id } = useParams() (react-router-dom).' : undefined,
            signedIn
                ? "Signed in: it renders in the app shell; useSession() gives the user (spaceboy api auth web)."
                : "Public: anyone can open it; add --signed-in for pages behind sign-in.",
        ]
            .filter(Boolean)
            .join("\n"),
        next: ["npm run typecheck", "spaceboy push"],
    }
}
