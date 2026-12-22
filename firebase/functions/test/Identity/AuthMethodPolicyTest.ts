import { expect } from "chai"
import type { AddressInfo } from "node:net"
import { buildAuthExpressApp } from "../../src/Services/Identity/BuiltinAuth/AuthHttpApi.js"
import {
    displayedAuthMethods,
    enabledAuthMethods,
} from "../../src/Services/Identity/BuiltinAuth/AuthMethodPolicy.js"
import { setLiveAuthConfigFetcherForTests } from "../../src/Services/Identity/BuiltinAuth/LiveAuthConfig.js"

/**
 * GET /auth/config is how the phone apps learn the deploy's sign-in methods:
 * they compile their own AUTH_METHODS into config files, which an edit to
 * repobot.deploy.json authMethods never reaches. The deployer writes that
 * list (in order) into the function's AUTH_METHODS, so /config must serve it
 * whenever nothing is live-toggled; before, it served null and the phones
 * kept the starter's email-code-first default while the web showed the
 * password form (rideshare rehearsal, 22 Dec 2026).
 */
describe("Sign-in methods shown to login surfaces (GET /auth/config)", function () {
    const envKeys = [
        "AUTH_METHODS",
        "VITE_AUTH_METHODS",
        "AUTH_EMAIL_CONFIG_SECRET",
        "GCP_PROJECT_ID",
        "AUTH_CONFIG_FILE",
    ] as const
    const originalEnv: Partial<Record<(typeof envKeys)[number], string>> = {}

    beforeEach(function () {
        for (const key of envKeys) {
            originalEnv[key] = process.env[key]
            delete process.env[key]
        }
        // A deployed environment's live-config source (the platform's secret).
        process.env.AUTH_EMAIL_CONFIG_SECRET = "test-env--auth-email-config"
        process.env.GCP_PROJECT_ID = "test-project"
        // No live (dashboard) config: the platform never toggled methods.
        setLiveAuthConfigFetcherForTests(async () => JSON.stringify({ templates: {}, sender: null }))
    })

    afterEach(function () {
        for (const key of envKeys) {
            if (originalEnv[key] === undefined) {
                delete process.env[key]
            } else {
                process.env[key] = originalEnv[key]
            }
        }
        setLiveAuthConfigFetcherForTests(undefined)
    })

    async function getConfig(): Promise<{ methods: string[] | null }> {
        const server = buildAuthExpressApp().listen(0)
        try {
            await new Promise<void>((resolve) => server.once("listening", () => resolve()))
            const { port } = server.address() as AddressInfo
            const response = await fetch(`http://127.0.0.1:${port}/config`)
            expect(response.status).to.equal(200)
            return (await response.json()) as { methods: string[] | null }
        } finally {
            server.close()
        }
    }

    it("serves the deploy-time AUTH_METHODS in order when nothing is live-toggled (password first stays first)", async function () {
        process.env.AUTH_METHODS = "password,email-code,anonymous"
        expect(await getConfig()).to.deep.equal({ methods: ["password", "email-code", "anonymous"] })
    })

    it("normalizes and dedupes the deploy-time list without reordering it", async function () {
        process.env.AUTH_METHODS = " Password , email-code,password,"
        expect(await displayedAuthMethods()).to.deep.equal(["password", "email-code"])
    })

    it("prefers the live (dashboard) methods over the deploy-time list", async function () {
        process.env.AUTH_METHODS = "password,email-code"
        setLiveAuthConfigFetcherForTests(async () =>
            JSON.stringify({ templates: {}, sender: null, methods: ["email-code", "google"] }),
        )
        expect(await getConfig()).to.deep.equal({ methods: ["email-code", "google"] })
    })

    it("serves null when no list is configured, so clients keep their build-time methods", async function () {
        expect(await getConfig()).to.deep.equal({ methods: null })
        // The server still enforces email codes only in that case.
        expect([...(await enabledAuthMethods())]).to.deep.equal(["email-code"])
    })

    it("enforces exactly the list it shows", async function () {
        process.env.AUTH_METHODS = "password,email-code"
        expect([...(await enabledAuthMethods())]).to.deep.equal(await displayedAuthMethods())
    })
})
