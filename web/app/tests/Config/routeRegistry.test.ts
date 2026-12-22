import { readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"

interface PageRoute {
    path: string
    page?: unknown
    signedIn?: boolean
}

// Loaded through import.meta.glob so a project refreshed before its route
// registry arrives (the refresh agent brings Config/kernelRoutes.tsx) skips
// these tests instead of failing to resolve the import.
const kernelModule = Object.values(
    import.meta.glob<{ kernelRoutes: Record<string, PageRoute> }>("../../src/Config/kernelRoutes.tsx", {
        eager: true,
    }),
)[0]
const routerModule = Object.values(
    import.meta.glob<{ routes: Record<string, PageRoute> }>("../../src/Config/Router.ts", { eager: true }),
)[0]
const appSource = readFileSync(path.resolve(__dirname, "../../src/App.tsx"), "utf8")
const hasRegistry = kernelModule !== undefined && appSource.includes("kernelRoutes")

describe.skipIf(!hasRegistry)("the route registry", () => {
    const kernelRoutes = kernelModule?.kernelRoutes ?? {}
    const routes = routerModule?.routes ?? {}

    it("carries every kernel page (an app entry may replace one), each with a page but the kernel-dispatched home", () => {
        for (const [key, route] of Object.entries(kernelRoutes)) {
            expect(routes[key], key).toBeDefined()
            if (key !== "home") expect(route.page, key).toBeDefined()
        }
        expect(kernelRoutes.settings?.signedIn).toBe(true)
        expect(kernelRoutes.login?.signedIn).toBeUndefined()
    })

    it("gives each path one entry", () => {
        const paths = Object.values(routes).map((route) => route.path)
        expect(new Set(paths).size).toBe(paths.length)
    })

    it("is the only place a page is registered: App.tsx renders it and names no page route itself", () => {
        expect(appSource).toMatch(/pages\s*\.filter\(\(route\) => route\.signedIn !== true\)/)
        expect(appSource).toMatch(/pages\s*\.filter\(\(route\) => route\.signedIn === true\)/)
        const named = [...appSource.matchAll(/<Route path=\{routes\.(\w+)\.path\}/g)].map((match) => match[1])
        expect(named).toEqual(["home"])
    })
})
