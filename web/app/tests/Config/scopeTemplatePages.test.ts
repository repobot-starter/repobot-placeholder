import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import * as scoping from "../../dev/scopeTemplatePages"
import {
    KERNEL_PAGE_IMPORTS,
    readBuildTemplateScope,
    scopeAppEntrySource,
    type BuildTemplateScope,
} from "../../dev/scopeTemplatePages"

const appDir = path.resolve(__dirname, "../..")
const repoRoot = path.resolve(appDir, "../..")
const appSource = readFileSync(path.join(appDir, "src/App.tsx"), "utf8")
const kernelRoutesPath = path.join(appDir, "src/Config/kernelRoutes.tsx")
// A project refreshed before its route registry arrives (the refresh agent
// brings kernelRoutes.tsx; dev/ comes with `spaceboy kernel upgrade`) still
// scopes App.tsx the old way: nothing here applies to it yet.
const hasRegistryScoping = existsSync(kernelRoutesPath) && "SCOPED_ENTRY_FILES" in scoping
const kernelRoutesSource = hasRegistryScoping ? readFileSync(kernelRoutesPath, "utf8") : ""
const KERNEL_ROUTES_STUB = "./ScopedTemplatePageStub"

/** The real repo's pack roots, with `activePackKey` as the active pack. */
function scopeFor(activePackKey: string): BuildTemplateScope {
    const base = readBuildTemplateScope(repoRoot)
    const catalog = JSON.parse(
        readFileSync(path.join(repoRoot, "packs", activePackKey, "catalog.json"), "utf8"),
    ) as { homeViewDir?: string }
    const activeTemplateRoot = catalog.homeViewDir?.replace(/^web\/app\//, "")
    return { ...base, enabled: true, reason: "scoped", activePackKey, activeTemplateRoot }
}

function lazyImportFor(componentName: string, source: string): string | undefined {
    const match = new RegExp(
        `const\\s+${componentName}\\s*=\\s*lazy\\(\\(\\)\\s*=>\\s*import\\("([^"]+)"\\)\\)`,
    ).exec(source)
    return match?.[1]
}

function isStubbed(componentName: string, source: string): boolean {
    return new RegExp(`const\\s+${componentName}\\s*=\\s*ScopedTemplatePageStub`).test(source)
}

describe.skipIf(!hasRegistryScoping)("build-time template scoping", () => {
    it("keeps the payments checkout journey when the active pack is not a selling pack", () => {
        // A field trial: PAYMENTS declared, active pack `auth`.
        const scoped = scopeAppEntrySource(kernelRoutesSource, scopeFor("auth"), KERNEL_ROUTES_STUB)
        for (const page of ["TestCheckoutPage", "CheckoutSuccessPage", "CheckoutCancelledPage"]) {
            expect(isStubbed(page, scoped ?? kernelRoutesSource), page).toBe(false)
            expect(lazyImportFor(page, scoped ?? kernelRoutesSource), page).toBeDefined()
        }
    })

    it("never scopes a kernel page, whichever pack is active", () => {
        const packKeys = readdirSync(path.join(repoRoot, "packs"), { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name)
            .filter((key) => {
                try {
                    const catalog = JSON.parse(
                        readFileSync(path.join(repoRoot, "packs", key, "catalog.json"), "utf8"),
                    ) as { homeViewDir?: unknown }
                    return typeof catalog.homeViewDir === "string"
                } catch {
                    return false
                }
            })
        expect(packKeys.length).toBeGreaterThan(0)
        for (const key of packKeys) {
            const scoped =
                scopeAppEntrySource(kernelRoutesSource, scopeFor(key), KERNEL_ROUTES_STUB) ??
                kernelRoutesSource
            for (const importPath of KERNEL_PAGE_IMPORTS) {
                expect(scoped.includes(`import("${importPath}")`), `${importPath} with pack ${key}`).toBe(
                    true,
                )
            }
        }
    })

    it("scopes an inactive pack's home in App.tsx", () => {
        const scoped = scopeAppEntrySource(appSource, scopeFor("auth"))
        expect(isStubbed("BlankPage", scoped ?? ""), "BlankPage").toBe(true)
        expect(scoped).toMatch(/import ScopedTemplatePageStub from "\.\/Config\/ScopedTemplatePageStub"/)
    })

    it("lists every page routed on the payments kernel's checkout journey paths", () => {
        // The routes PaymentsService hands out; each must resolve to a kept page.
        for (const [routeKey, pathValue] of [
            ["checkoutTest", "/checkout/test"],
            ["checkoutSuccess", "/checkout/success"],
            ["checkoutCancelled", "/checkout/cancelled"],
        ] as const) {
            const route = new RegExp(`${routeKey}: \\{ path: "${pathValue}", page: ([A-Za-z0-9_]+) \\}`).exec(
                kernelRoutesSource,
            )
            expect(route, routeKey).not.toBeNull()
            const importPath = lazyImportFor(route?.[1] ?? "", kernelRoutesSource)
            expect(importPath && KERNEL_PAGE_IMPORTS.has(importPath), `${routeKey} -> ${importPath}`).toBe(
                true,
            )
        }
    })
})
