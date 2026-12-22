import type React from "react"
import { lazy } from "react"

/**
 * One page of the app. `page` is what renders at `path` (lazy-loaded, so the
 * bundle only carries pages a visitor opens); `signedIn` pages render inside
 * the signed-in shell and send signed-out visitors to /login. An entry
 * without `page` names a path only (links, redirects).
 */
export interface PageRoute {
    path: string
    page?: React.ComponentType
    signedIn?: boolean
    /** The kernel's Projects/Users demo: routed only while the IA declares no dashboard of its own. */
    exemplar?: boolean
}

// Kernel pages. Kernel-owned and refresh-managed (this file is in
// web/app/src/.pristine-manifest.json): the app adds and overrides pages in
// Config/Router.ts, which spreads these first. Only kernel surfaces are
// imported here, so a refresh compiles in any project; app code (Team/)
// is routed from Router.ts.
const LoginPage = lazy(() => import("../View/LoginPage/LoginPage"))
const ThemeGalleryPage = lazy(() => import("../View/ThemeGallery/ThemeGalleryPage"))
const MarketingGalleryPage = lazy(() => import("../View/MarketingGallery/MarketingGalleryPage"))
const AppChromeGalleryPage = lazy(() => import("../View/AppChromeGallery/AppChromeGalleryPage"))
const OrdersExemplarPage = lazy(() => import("../View/OrdersExemplar/OrdersExemplarPage"))
const ConsoleGalleryPage = lazy(() => import("../View/ConsoleGallery/ConsoleGalleryPage"))
const LandingKernelPage = lazy(() => import("../View/Landing/LandingPage"))
const TestCheckoutPage = lazy(() => import("../View/Shop/TestCheckoutPage"))
const CheckoutSuccessPage = lazy(() => import("../View/Shop/CheckoutSuccessPage"))
const CheckoutCancelledPage = lazy(() => import("../View/Shop/CheckoutCancelledPage"))
const SubscribePage = lazy(() => import("../View/Billing/SubscribePage"))
const TestBillingPage = lazy(() => import("../View/Billing/TestBillingPage"))
const ProjectsPage = lazy(() => import("../View/QueryView/Pages/Projects/ProjectsPage"))
const UsersPage = lazy(() => import("../View/QueryView/Pages/Users/UsersPage"))
const SettingsPage = lazy(() => import("../View/Settings/SettingsPage"))

export const kernelRoutes = {
    /** The kernel dispatches "/": the manifest's marketing home, else the active pack's home. */
    home: { path: "/" },
    /** Checkout journey (payments kernel); buyers are anonymous. */
    checkoutTest: { path: "/checkout/test", page: TestCheckoutPage },
    checkoutSuccess: { path: "/checkout/success", page: CheckoutSuccessPage },
    checkoutCancelled: { path: "/checkout/cancelled", page: CheckoutCancelledPage },
    /**
     * Subscription journey: these gate on auth in-page (signed-out visitors
     * go to sign-up first) because a pricing-page CTA must welcome new
     * visitors. /billing/test stands in for Stripe's portal (PAYMENTS_MODE=local).
     */
    subscribe: { path: "/subscribe", page: SubscribePage },
    billingTest: { path: "/billing/test", page: TestBillingPage },
    /** Every auth entry point renders the same surface; LoginPage reads the path to pick its view. */
    login: { path: "/login", page: LoginPage },
    signup: { path: "/signup", page: LoginPage },
    forgotPassword: { path: "/forgot-password", page: LoginPage },
    resetPassword: { path: "/reset-password", page: LoginPage },
    magicLink: { path: "/magic-link", page: LoginPage },
    users: { path: "/users", page: UsersPage, signedIn: true, exemplar: true },
    projects: { path: "/projects", page: ProjectsPage, signedIn: true, exemplar: true },
    /** Signed-in account settings: profile, auth identity, sign out. */
    settings: { path: "/settings", page: SettingsPage, signedIn: true },
    /** Galleries live under /theme so the robots disallow prefix covers them. */
    theme: { path: "/theme", page: ThemeGalleryPage },
    marketingGallery: { path: "/theme/marketing", page: MarketingGalleryPage },
    appChromeGallery: { path: "/theme/app", page: AppChromeGalleryPage },
    ordersExemplar: { path: "/theme/orders", page: OrdersExemplarPage },
    /** `?screen=` picks a console kit screen, `?folded=1` folds the rail, `?mode=dark` the dark theme. */
    consoleGallery: { path: "/theme/console", page: ConsoleGalleryPage },
    /** Landing kernel exemplar: a full page composed from a LandingConfig. */
    landing: { path: "/landing", page: LandingKernelPage },
} satisfies Record<string, PageRoute>
