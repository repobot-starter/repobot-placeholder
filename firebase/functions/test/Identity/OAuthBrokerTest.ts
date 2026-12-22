import crypto from "node:crypto"
import type { AddressInfo } from "node:net"
import { expect } from "chai"
import { eq } from "drizzle-orm"
import { jwtVerify } from "jose"
import * as sinon from "sinon"
import { buildAuthExpressApp } from "../../src/CloudFunctions/Auth.js"
import { authIdentitiesTable } from "../../src/Data/Identity/AuthIdentity.js"
import { oauthTokensTable } from "../../src/Data/Identity/OAuthToken.js"
import { identityDb } from "../../src/Data/IdentityDatabase.js"
import { builtinAuthService } from "../../src/Services/Identity/BuiltinAuth/BuiltinAuthService.js"
import { oauthProviders, scopeWithExtras } from "../../src/Services/Identity/BuiltinAuth/OAuthProviders.js"
import { getOAuthAccessToken } from "../../src/Services/Identity/BuiltinAuth/OAuthTokens.js"
import { brokerKey as brokerKeyOf } from "../../src/Services/Identity/BuiltinAuth/OAuthBroker.js"
import { randomEmail } from "../Utils/Factories/RandomValues.js"

/**
 * Development sign-in through the platform's shared OAuth client, from the
 * kernel's side (OAuthBroker.ts), and the provider tokens app code reads
 * (OAuthTokens.ts). The platform's broker and GitHub are faked at fetch;
 * the auth API runs for real.
 */
describe("OAuth broker and provider tokens (kernel side)", function () {
    const originalEnv = { ...process.env }
    const PROXY = "https://us-central1-platform.cloudfunctions.net/auth__request__oauth_proxy"
    const AUTH_ORIGIN = "https://us-central1-proj.cloudfunctions.net/slug__auth__request__api"
    const APP = "https://app.example.test"
    const realFetch = globalThis.fetch

    beforeEach(function () {
        process.env.AUTH_MODE = "builtin"
        process.env.AUTH_JWT_SECRET = "ab".repeat(32)
        process.env.AUTH_PUBLIC_URL = AUTH_ORIGIN
        process.env.AUTH_OAUTH_PROXY_URL = PROXY
        process.env.APP_BASE_URL = APP
        process.env.AUTH_METHODS = "email-code,github"
        process.env.AUTH_OAUTH_BROKER_PROVIDERS = "github,google"
        process.env.GITHUB_SIGNIN_SCOPES = "repo"
        delete process.env.GITHUB_SIGNIN_CLIENT_ID
        delete process.env.GITHUB_SIGNIN_CLIENT_SECRET
    })

    afterEach(function () {
        process.env = { ...originalEnv }
        sinon.restore()
    })

    function brokerKey(): Uint8Array {
        return new Uint8Array(
            crypto.hkdfSync(
                "sha256",
                Buffer.from("ab".repeat(32), "hex"),
                Buffer.alloc(0),
                "spaceboy-oauth-broker.v1",
                32,
            ),
        )
    }

    async function withServer<T>(run: (base: string) => Promise<T>): Promise<T> {
        const server = buildAuthExpressApp().listen(0)
        try {
            return await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
        } finally {
            server.close()
        }
    }

    it("asks for the sign-in scopes plus the app's extra ones", function () {
        expect(scopeWithExtras("read:user user:email", "GITHUB_SIGNIN_SCOPES")).to.equal(
            "read:user user:email repo",
        )
        process.env.GITHUB_SIGNIN_SCOPES = 'repo, read:org bad"scope&x=1 read:user'
        expect(oauthProviders.github.requestedScope()).to.equal("read:user user:email repo read:org")
        process.env.GOOGLE_SIGNIN_SCOPES = ""
        expect(oauthProviders.google.requestedScope()).to.equal("openid email profile")
    })

    it("brokers only listed providers, never over a client of the environment's own, never PKCE providers", function () {
        expect(oauthProviders.github.isBrokered()).to.equal(true)
        expect(oauthProviders.github.isConfigured()).to.equal(true)
        expect(oauthProviders.google.isBrokered()).to.equal(true)
        process.env.AUTH_OAUTH_BROKER_PROVIDERS = "github,google,x,apple"
        expect(oauthProviders.x.isBrokered()).to.equal(false)
        expect(oauthProviders.apple.isBrokered()).to.equal(false)
        expect(oauthProviders.discord.isBrokered()).to.equal(false)
        process.env.GITHUB_SIGNIN_CLIENT_ID = "own-id"
        process.env.GITHUB_SIGNIN_CLIENT_SECRET = "own-secret"
        expect(oauthProviders.github.isBrokered()).to.equal(false)
        delete process.env.AUTH_OAUTH_PROXY_URL
        expect(oauthProviders.google.isBrokered()).to.equal(false)
    })

    it("sends a brokered start to the platform with a request signed by the broker key", async function () {
        await withServer(async (base) => {
            const response = await realFetch(
                `${base}/github/start?redirect_to=${encodeURIComponent(`${APP}/`)}`,
                {
                    redirect: "manual",
                },
            )
            expect(response.status).to.equal(303)
            const location = new URL(response.headers.get("location")!)
            expect(`${location.origin}${location.pathname}`).to.equal(`${PROXY}/github/broker/start`)
            const { payload } = await jwtVerify(location.searchParams.get("request")!, brokerKey(), {
                audience: "spaceboy-oauth-broker",
            })
            expect(payload).to.include({
                origin: AUTH_ORIGIN,
                provider: "github",
                scope: "read:user user:email repo",
            })
            // A one-time id per request: the broker opens one flow per jti.
            expect(payload.jti).to.be.a("string").with.length.greaterThan(15)
            // The flow's own state rides along untouched, still verifiable here.
            const state = await jwtVerify(payload.state as string, Buffer.from("ab".repeat(32), "hex"))
            expect(state.payload.redirect_to).to.equal(`${APP}/`)
            expect(state.payload.origin).to.equal(AUTH_ORIGIN)
        })
    })

    it("redeems the broker code, signs the user in, and keeps the token for server code", async function () {
        const email = randomEmail()
        let redeemAuthorization: string | undefined
        let redeemBody: unknown
        sinon
            .stub(globalThis, "fetch")
            .callsFake(async (input: string | URL | Request, init?: RequestInit) => {
                const url = String(input instanceof Request ? input.url : input)
                if (url === `${PROXY}/broker/redeem`) {
                    redeemAuthorization = new Headers(init?.headers).get("authorization") ?? undefined
                    redeemBody = JSON.parse(String(init?.body))
                    return Response.json({
                        provider: "github",
                        access_token: "gho_user",
                        scope: "read:user,user:email,repo",
                    })
                }
                if (url === "https://api.github.com/user") {
                    return Response.json({ id: 4242, login: "octo", name: "Octo Cat" })
                }
                if (url === "https://api.github.com/user/emails") {
                    return Response.json([{ email, primary: true, verified: true }])
                }
                return await realFetch(input, init)
            })
        await withServer(async (base) => {
            const started = await realFetch(
                `${base}/github/start?redirect_to=${encodeURIComponent(`${APP}/`)}`,
                {
                    redirect: "manual",
                },
            )
            const request = new URL(started.headers.get("location")!).searchParams.get("request")!
            const { payload } = await jwtVerify(request, brokerKey())
            const callback = await realFetch(
                `${base}/github/callback?state=${encodeURIComponent(payload.state as string)}&broker_code=one-time-code`,
                { redirect: "manual" },
            )
            expect(callback.status, await callback.clone().text()).to.equal(303)
            expect(callback.headers.get("location")).to.match(new RegExp(`^${APP}/#access_token=`))
        })
        expect(redeemBody).to.deep.equal({ code: "one-time-code" })
        const bearer = redeemAuthorization!.replace("Bearer ", "")
        const redeemClaims = await jwtVerify(bearer, brokerKey(), {
            audience: "spaceboy-oauth-broker-redeem",
        })
        expect(redeemClaims.payload.origin).to.equal(AUTH_ORIGIN)
        // The bearer names the one code it redeems.
        expect(redeemClaims.payload.code_hash).to.equal(
            crypto.createHash("sha256").update("one-time-code").digest("hex"),
        )

        const [identity] = await identityDb
            .select()
            .from(authIdentitiesTable)
            .where(eq(authIdentitiesTable.email, email))
        expect(identity!.githubSubject).to.equal("4242")
        const token = await getOAuthAccessToken(identity!.id, "github")
        expect(token).to.deep.equal({ accessToken: "gho_user", scopes: ["read:user", "user:email", "repo"] })
        // At rest it is encrypted.
        const [row] = await identityDb
            .select()
            .from(oauthTokensTable)
            .where(eq(oauthTokensTable.authSubject, identity!.id))
        expect(row!.accessTokenEncrypted).not.to.contain("gho_user")
    })

    it("refuses a broker code where the provider is not brokered", async function () {
        process.env.GITHUB_SIGNIN_CLIENT_ID = "own-id"
        process.env.GITHUB_SIGNIN_CLIENT_SECRET = "own-secret"
        const fetchSpy = sinon.spy(globalThis, "fetch")
        await withServer(async (base) => {
            const started = await realFetch(
                `${base}/github/start?redirect_to=${encodeURIComponent(`${APP}/`)}`,
                {
                    redirect: "manual",
                },
            )
            // Own client: straight to GitHub, as before.
            const authorize = new URL(started.headers.get("location")!)
            expect(authorize.origin).to.equal("https://github.com")
            expect(authorize.searchParams.get("scope")).to.equal("read:user user:email repo")
            const state = authorize.searchParams.get("state")!
            const callback = await realFetch(
                `${base}/github/callback?state=${encodeURIComponent(state)}&broker_code=injected`,
                { redirect: "manual" },
            )
            expect(callback.status).to.not.equal(303)
        })
        expect(fetchSpy.getCalls().some((call) => String(call.args[0]).includes("/broker/redeem"))).to.equal(
            false,
        )
    })

    it("replaces the token on the next sign-in and deletes it with the identity", async function () {
        sinon.stub(globalThis, "fetch").resolves(new Response(null, { status: 204 }))
        const email = randomEmail()
        await builtinAuthService.signInWithOAuthProfile({
            provider: "github",
            subject: "777",
            email,
            emailVerified: true,
            providerToken: { accessToken: "first", scope: "read:user" },
        })
        const [identity] = await identityDb
            .select()
            .from(authIdentitiesTable)
            .where(eq(authIdentitiesTable.email, email))
        await builtinAuthService.signInWithOAuthProfile({
            provider: "github",
            subject: "777",
            email,
            emailVerified: true,
            providerToken: { accessToken: "second", scope: "read:user,repo", expiresIn: 3600 },
        })
        const token = await getOAuthAccessToken(identity!.id, "github")
        expect(token?.accessToken).to.equal("second")
        expect(token?.scopes).to.deep.equal(["read:user", "repo"])
        expect(token?.expiresAt).to.be.instanceOf(Date)
        await builtinAuthService.deleteIdentity(identity!.id)
        expect(await getOAuthAccessToken(identity!.id, "github")).to.equal(undefined)
    })

    it("keeps provider tokens only when the app declares authScopes, and forgets them when it stops", async function () {
        const email = randomEmail()
        process.env.GITHUB_SIGNIN_SCOPES = ""
        await builtinAuthService.signInWithOAuthProfile({
            provider: "github",
            subject: "901",
            email,
            emailVerified: true,
            providerToken: { accessToken: "not-kept", scope: "read:user" },
        })
        const [identity] = await identityDb
            .select()
            .from(authIdentitiesTable)
            .where(eq(authIdentitiesTable.email, email))
        expect(await getOAuthAccessToken(identity!.id, "github")).to.equal(undefined)
        process.env.GITHUB_SIGNIN_SCOPES = "repo"
        await builtinAuthService.signInWithOAuthProfile({
            provider: "github",
            subject: "901",
            email,
            emailVerified: true,
            providerToken: { accessToken: "kept", scope: "read:user,repo" },
        })
        expect((await getOAuthAccessToken(identity!.id, "github"))?.accessToken).to.equal("kept")
        delete process.env.GITHUB_SIGNIN_SCOPES
        await builtinAuthService.signInWithOAuthProfile({
            provider: "github",
            subject: "901",
            email,
            emailVerified: true,
            providerToken: { accessToken: "again", scope: "read:user" },
        })
        expect(await getOAuthAccessToken(identity!.id, "github")).to.equal(undefined)
    })

    it("revokes kept tokens at the provider when the account is deleted", async function () {
        process.env.GOOGLE_SIGNIN_SCOPES = "openid"
        const calls: { url: string; init?: RequestInit }[] = []
        sinon
            .stub(globalThis, "fetch")
            .callsFake(async (input: string | URL | Request, init?: RequestInit) => {
                calls.push({ url: String(input instanceof Request ? input.url : input), init })
                return new Response(null, { status: 204 })
            })
        const signIn = async (provider: "github" | "google", accessToken: string): Promise<string> => {
            const email = randomEmail()
            await builtinAuthService.signInWithOAuthProfile({
                provider,
                subject: `${provider}-${accessToken}`,
                email,
                emailVerified: true,
                providerToken: { accessToken, scope: "x" },
            })
            const [identity] = await identityDb
                .select()
                .from(authIdentitiesTable)
                .where(eq(authIdentitiesTable.email, email))
            return identity!.id
        }

        // Brokered GitHub: through the platform, which holds the shared secret.
        await builtinAuthService.deleteIdentity(await signIn("github", "gho_brokered"))
        const brokered = calls.find((call) => call.url === `${PROXY}/broker/revoke`)
        expect(brokered, JSON.stringify(calls.map((call) => call.url))).to.not.equal(undefined)
        expect(JSON.parse(String(brokered!.init?.body))).to.deep.equal({
            provider: "github",
            token: "gho_brokered",
        })
        const bearer = new Headers(brokered!.init?.headers).get("authorization")!.replace("Bearer ", "")
        const claims = await jwtVerify(bearer, brokerKey(), { audience: "spaceboy-oauth-broker-revoke" })
        expect(claims.payload.token_hash).to.equal(
            crypto.createHash("sha256").update("gho_brokered").digest("hex"),
        )

        // Own GitHub client: straight to GitHub with the app's credentials.
        process.env.GITHUB_SIGNIN_CLIENT_ID = "own-id"
        process.env.GITHUB_SIGNIN_CLIENT_SECRET = "own-secret"
        await builtinAuthService.deleteIdentity(await signIn("github", "gho_own"))
        const own = calls.find((call) => call.url === "https://api.github.com/applications/own-id/token")
        expect(own?.init?.method).to.equal("DELETE")

        // Google: the token alone.
        await builtinAuthService.deleteIdentity(await signIn("google", "ya29.google"))
        const google = calls.find((call) => call.url === "https://oauth2.googleapis.com/revoke")
        expect(String(google?.init?.body)).to.contain("token=ya29.google")
    })

    it("refuses an AUTH_JWT_SECRET shorter than 32 bytes for the broker key", function () {
        process.env.AUTH_JWT_SECRET = "ab".repeat(8)
        expect(() => brokerKeyOf()).to.throw()
    })
})
