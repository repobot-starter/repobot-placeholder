import { lazy } from "react"
import { kernelRoutes, type PageRoute } from "./kernelRoutes"
import { projectManifest } from "./projectManifest"

/**
 * Every page, one entry each: `name: { path, page: lazy(() => import("../View/<Area>/<Name>Page")), signedIn }`.
 * `spaceboy add page <name> --path /x [--signed-in]` writes a page and its entry. App.tsx renders them
 * all; `signedIn` pages render in the signed-in shell. Link with `routes.<name>.path`. The kernel's
 * pages (kernelRoutes.tsx) come first; an entry here with the same key replaces one.
 */
export const routes = {
    ...kernelRoutes,
    /** The account's people and invitations; invitation emails link to /team?invitation=<token>. */
    team: { path: "/team", page: lazy(() => import("../Team/TeamPage")), signedIn: true },
    // <ia:routes> managed by scripts/scaffold-ia.mjs — do not edit inside.
    // </ia:routes>
} satisfies Record<string, PageRoute>

/** Where unknown paths land — the public first-impression page. */
export const defaultRoutePath = routes.home.path

const declaredDestinationPath = projectManifest.dashboard.destinations[0]?.path
const registeredRoutePaths = new Set(Object.values(routes).map((route) => route.path))
export const authReturnToParam = "returnTo"

/**
 * Where signed-in users go after login: the first dashboard destination the
 * project IA declares (docs/project-ia.md), else the kernel exemplar app.
 * The declared destination only counts once scaffold:ia has registered its
 * route — before then (raw kernel, demo builds) it would resolve to the
 * unknown-path handler and bounce signed-in users to the marketing page.
 */
export const postAuthRoutePath =
    declaredDestinationPath !== undefined && registeredRoutePaths.has(declaredDestinationPath)
        ? declaredDestinationPath
        : routes.projects.path

/** The label marketing chrome gives its link to postAuthRoutePath for a signed-in visitor. */
export const postAuthRouteLabel =
    postAuthRoutePath === declaredDestinationPath
        ? (projectManifest.dashboard.destinations[0]?.label ?? "Open app")
        : "Open app"

/** Build an auth entry URL that carries the destination to restore after sign-in. */
export function authRouteWithReturnTo(authPath: string, returnToPath: string): string {
    const search = new URLSearchParams({ [authReturnToParam]: returnToPath }).toString()
    return `${authPath}?${search}`
}

/** Resolve and sanitize a post-auth destination from the auth route's query string. */
export function postAuthRouteFromSearch(search: string): string {
    const candidate = new URLSearchParams(search).get(authReturnToParam)
    if (
        candidate !== null &&
        candidate.startsWith("/") &&
        !candidate.startsWith("//") &&
        !candidate.startsWith("/\\")
    ) {
        return candidate
    }
    return postAuthRoutePath
}
