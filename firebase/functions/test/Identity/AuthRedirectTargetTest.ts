import { expect } from "chai"
import { emailLinkRedirectTarget, validatedRedirectTarget } from "../../src/CloudFunctions/Auth.js"

describe("validatedRedirectTarget", function () {
    const appBaseUrl = "https://site.example.com"
    let original: string | undefined

    before(function () {
        original = process.env.APP_BASE_URL
        process.env.APP_BASE_URL = appBaseUrl
    })

    after(function () {
        if (original === undefined) {
            delete process.env.APP_BASE_URL
        } else {
            process.env.APP_BASE_URL = original
        }
    })

    it("defaults to the app origin", function () {
        expect(validatedRedirectTarget(undefined)).to.equal(appBaseUrl)
        expect(validatedRedirectTarget("")).to.equal(appBaseUrl)
    })

    it("keeps pages on the app origin, with their query", function () {
        const target = `${appBaseUrl}/signup?returnTo=%2Foverview`
        expect(validatedRedirectTarget(target)).to.equal(target)
    })

    it("refuses hosts that merely start with the app origin", function () {
        expect(validatedRedirectTarget("https://site.example.com.evil.test/login")).to.equal(appBaseUrl)
        expect(validatedRedirectTarget("https://site.example.comevil.test/")).to.equal(appBaseUrl)
    })

    it("refuses other origins and script-bearing schemes", function () {
        expect(validatedRedirectTarget("https://evil.test/")).to.equal(appBaseUrl)
        expect(validatedRedirectTarget("javascript:alert(1)")).to.equal(appBaseUrl)
        expect(validatedRedirectTarget("data:text/html,hi")).to.equal(appBaseUrl)
    })

    it("allows localhost and native deep links in the local emulator", function () {
        const posture = process.env.DEPLOY_POSTURE
        delete process.env.DEPLOY_POSTURE
        try {
            expect(validatedRedirectTarget("http://localhost:5173/login")).to.equal(
                "http://localhost:5173/login",
            )
            expect(validatedRedirectTarget("app://auth-callback")).to.equal("app://auth-callback")
        } finally {
            if (posture !== undefined) {
                process.env.DEPLOY_POSTURE = posture
            }
        }
    })

    describe("deployed (AUTH_REDIRECT_ALLOWLIST)", function () {
        const saved: Record<string, string | undefined> = {}

        beforeEach(function () {
            saved.DEPLOY_POSTURE = process.env.DEPLOY_POSTURE
            saved.AUTH_REDIRECT_ALLOWLIST = process.env.AUTH_REDIRECT_ALLOWLIST
            process.env.AUTH_REDIRECT_ALLOWLIST =
                "com.example.app://,baseapp-dev://,http://localhost:5173/app"
        })

        afterEach(function () {
            for (const [key, value] of Object.entries(saved)) {
                if (value === undefined) {
                    delete process.env[key]
                } else {
                    process.env[key] = value
                }
            }
        })

        it("allows registered loopback ports and paths in development only", function () {
            process.env.DEPLOY_POSTURE = "dev"
            expect(validatedRedirectTarget("http://localhost:5173/app")).to.equal("http://localhost:5173/app")
            expect(validatedRedirectTarget("http://localhost:5173/app/callback")).to.equal(
                "http://localhost:5173/app/callback",
            )
            expect(validatedRedirectTarget("http://localhost:5173/other")).to.equal(appBaseUrl)
            expect(validatedRedirectTarget("http://localhost:8080/app")).to.equal(appBaseUrl)
            expect(validatedRedirectTarget("http://127.0.0.1:5173/app")).to.equal(appBaseUrl)
            expect(validatedRedirectTarget("http://user:pw@localhost:5173/app")).to.equal(appBaseUrl)
            process.env.DEPLOY_POSTURE = "prod"
            expect(validatedRedirectTarget("http://localhost:5173/app")).to.equal(appBaseUrl)
        })

        it("allows only registered native schemes", function () {
            process.env.DEPLOY_POSTURE = "prod"
            expect(validatedRedirectTarget("com.example.app://auth/callback")).to.equal(
                "com.example.app://auth/callback",
            )
            expect(validatedRedirectTarget("baseapp-dev://auth/callback")).to.equal(
                "baseapp-dev://auth/callback",
            )
            expect(validatedRedirectTarget("evilapp://auth/callback")).to.equal(appBaseUrl)
            delete process.env.AUTH_REDIRECT_ALLOWLIST
            expect(validatedRedirectTarget("baseapp-dev://auth/callback")).to.equal(appBaseUrl)
        })
    })

    it("keeps emailed links on the web: deep links fall back to the default", function () {
        const page = `${appBaseUrl}/login?returnTo=%2Foverview`
        expect(emailLinkRedirectTarget(page)).to.equal(page)
        expect(emailLinkRedirectTarget("app://auth-callback")).to.equal(undefined)
        expect(emailLinkRedirectTarget("https://evil.test/")).to.equal(appBaseUrl)
        expect(emailLinkRedirectTarget(undefined)).to.equal(undefined)
    })
})
