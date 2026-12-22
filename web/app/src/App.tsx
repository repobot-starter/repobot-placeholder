import { Spinner } from "@ui"
import React, { lazy, Suspense } from "react"
import { Navigate, Route, Routes, useLocation } from "react-router-dom"
import { activePack, PackKey } from "./Config/activePack"
import { MarketingLinkInterceptor } from "./Config/MarketingLinkInterceptor"
import { PageviewBeacon } from "./Config/PageviewBeacon"
import { ScrollReset } from "./Config/ScrollReset"
import { marketingHomePage, projectManifest } from "./Config/projectManifest"
import { ProtectedRoutes } from "./Config/ProtectedRoutes"
import { kernelRoutes, type PageRoute } from "./Config/kernelRoutes"
import { defaultRoutePath, postAuthRoutePath, routes } from "./Config/Router"
import PublishedFreeFooter from "./View/Site/PublishedFreeFooter"

// Pages come from the route registry (Config/Router.ts: the app's entries
// over Config/kernelRoutes.tsx). This file renders it and is kernel-owned.
// The active pack's home is lazy-loaded here so a build bundles only the
// active pack's pages (dev/scopeTemplatePages.ts).
const BlankPage = lazy(() => import("./View/Blank/BlankPage"))
const AppLayout = lazy(() => import("./View/Navbar/AppLayout"))
const SitePage = lazy(() => import("./View/Site/SitePage"))

/**
 * Every registered page with something to render. A registry written before
 * entries carried `page` (an older Router.ts) still gets the kernel's pages:
 * fields missing on the app's entry come from the kernel entry of that name.
 * The Projects/Users exemplar renders only while no declared dashboard
 * destination is registered (postAuthRoutePath falls back to it).
 */
function registeredPages(): (PageRoute & { key: string; page: React.ComponentType })[] {
    const kernel: Record<string, PageRoute> = kernelRoutes
    const showExemplar = postAuthRoutePath === kernelRoutes.projects.path
    return Object.entries(routes as Record<string, PageRoute>).flatMap(([key, route]) => {
        const entry = { ...kernel[key], ...route }
        if (key === "home" || entry.page === undefined || (entry.exemplar === true && !showExemplar))
            return []
        return [{ ...entry, key, page: entry.page }]
    })
}

const pages = registeredPages()

/** The active pack owns `/`. */
const homePageByPack: Record<PackKey, () => React.ReactElement> = {
    blank: () => <BlankPage />,
    // The auth pack's product IS the kernel's account flows: land on login.
    auth: () => <NavigateToLogin />,
}

/**
 * The auth pack's home redirect. Auth emails and OAuth land on the site root
 * carrying credentials in the URL (`#access_token=...`), and the auth client
 * parses them from the URL asynchronously — so the redirect must carry
 * search + hash along to /login, or signing in via an email link silently
 * drops the session.
 */
function NavigateToLogin(): React.ReactElement {
    const location = useLocation()
    return (
        <Navigate
            to={{ pathname: routes.login.path, search: location.search, hash: location.hash }}
            replace
        />
    )
}

function HomePage(): React.ReactElement {
    // The registry may give "/" its own page (a manifest page declared
    // "render": "custom", checked by verify-manifest-routes).
    const OwnedHome = (routes as Record<string, PageRoute>).home?.page
    if (OwnedHome !== undefined) {
        return <OwnedHome />
    }
    // A manifest marketing page at "/" (repobot.project.json) outranks the
    // pack map: projects provisioned with an IA get their marketing home even
    // on the blank pack, while pack-owned homes keep working without one.
    const manifestHome = marketingHomePage()
    if (manifestHome !== undefined) {
        return <SitePage pageId={manifestHome.id} />
    }
    return (homePageByPack[activePack.key] ?? homePageByPack.blank)()
}

function RouteFallback(): React.ReactElement {
    return (
        <div style={{ display: "flex", justifyContent: "center", paddingTop: "40vh" }}>
            <Spinner size="lg" />
        </div>
    )
}

export default function App(): React.ReactElement {
    return (
        <Suspense fallback={<RouteFallback />}>
            {/* First-party analytics: one cookieless ping per route change. */}
            <PageviewBeacon />
            {/* Marketing anchors ride the SPA router — no full reloads. */}
            <MarketingLinkInterceptor />
            {/* New pages start at the top; back/forward keep their place. */}
            <ScrollReset />
            <Routes>
                <Route path={routes.home.path} element={<HomePage />} />
                {pages
                    .filter((route) => route.signedIn !== true)
                    .map(({ key, path, page: Page }) => (
                        <Route key={key} path={path} element={<Page />} />
                    ))}
                {/* Public marketing pages from repobot.project.json (docs/project-ia.md).
                    A page declared "render": "custom" has its own registry entry. */}
                {projectManifest.marketing.pages
                    .filter((page) => page.path !== "/" && page.render !== "custom")
                    .map((page) => (
                        <Route key={page.id} path={page.path} element={<SitePage pageId={page.id} />} />
                    ))}
                <Route element={<ProtectedRoutes />}>
                    <Route element={<AppLayout />}>
                        {pages
                            .filter((route) => route.signedIn === true)
                            .map(({ key, path, page: Page }) => (
                                <Route key={key} path={path} element={<Page />} />
                            ))}
                    </Route>
                </Route>
                <Route path="*" element={<Navigate to={defaultRoutePath} replace />} />
            </Routes>
            <PublishedFreeFooter />
        </Suspense>
    )
}
