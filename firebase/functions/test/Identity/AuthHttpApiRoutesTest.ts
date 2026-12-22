import { expect } from "chai"
import { buildAuthExpressApp } from "../../src/Services/Identity/BuiltinAuth/AuthHttpApi.js"

/**
 * The site router serves these routes at https://<site>/auth/<route> (the
 * platform's SiteRouter authLink.mjs AUTH_API_ROUTES); any other /auth/ path
 * is the app's own page. This is the same list: a route added here without
 * the router is unreachable at the site, and one the router forwards that
 * the auth API lacks shadows an app's page. Change both together (until a
 * contract package holds the list for both).
 */
const AUTH_API_ROUTES = [
    "POST /otp",
    "POST /verify",
    "POST /signup",
    "POST /token",
    "POST /anonymous",
    "POST /recover",
    "POST /password",
    "GET /password/status",
    "POST /signout",
    "GET /config",
    "GET /confirm",
    "GET /:provider/start",
    "GET /:provider/callback",
    "POST /apple/callback",
    "POST /apple/native",
    "POST /mfa/enroll",
    "POST /mfa/confirm",
    "POST /mfa/verify",
    "POST /mfa/disable",
    "GET /mfa/status",
]

interface RouteLayer {
    route?: { path: string; methods: Record<string, boolean> }
}

describe("AuthHttpApi routes match the site router's /auth/** list", function () {
    it("serves exactly the routes the router forwards", function () {
        const app = buildAuthExpressApp() as unknown as { _router: { stack: RouteLayer[] } }
        const served = app._router.stack.flatMap((layer) =>
            layer.route
                ? Object.keys(layer.route.methods).map(
                      (method) => `${method.toUpperCase()} ${layer.route!.path}`,
                  )
                : [],
        )
        expect(served).to.have.members(AUTH_API_ROUTES)
        expect(served).to.have.lengthOf(AUTH_API_ROUTES.length)
    })
})
