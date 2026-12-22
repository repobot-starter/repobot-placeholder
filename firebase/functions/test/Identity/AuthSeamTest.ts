import { readFileSync } from "node:fs"
import { expect } from "chai"
import type { Request } from "express"
import { FakeMailWrapper, setMailWrapperForTests } from "../../src/DependencyWrappers/MailWrapper/index.js"
import { auth, siteUrl } from "../../src/Services/Identity/Auth.js"
import { builtinAuthService } from "../../src/Services/Identity/BuiltinAuth/BuiltinAuthService.js"
import { resetValidatedEnvForTests } from "../../src/Utils/Env.js"

/** A request carrying only an Authorization header, as Express hands it to a route. */
function requestWith(token?: string): Request {
    return {
        headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
        socket: {},
    } as unknown as Request
}

async function withEnv(
    overrides: Record<string, string | undefined>,
    block: () => Promise<void>,
): Promise<void> {
    const originals = Object.fromEntries(Object.keys(overrides).map((name) => [name, process.env[name]]))
    const apply = (values: Record<string, string | undefined>) => {
        for (const [name, value] of Object.entries(values)) {
            if (value === undefined) delete process.env[name]
            else process.env[name] = value
        }
        resetValidatedEnvForTests()
    }
    apply(overrides)
    try {
        await block()
    } finally {
        apply(originals)
    }
}

/** The token in a sign-in URL, redeemed the way GET /confirm redeems it. */
async function redeem(signInUrl: string): Promise<string> {
    const token = new URL(signInUrl).searchParams.get("token")!
    const result = await builtinAuthService.consumeLinkToken(token)
    if (result.kind !== "session") throw new Error("expected a session")
    return result.session.accessToken
}

describe("auth (Services/Identity/Auth.ts)", function () {
    const env = {
        AUTH_MODE: "builtin",
        AUTH_JWT_SECRET: "bb".repeat(32),
        APP_BASE_URL: "https://app.example.test",
        AUTH_METHODS: "email-code,password,anonymous",
    }
    let restore: Record<string, string | undefined>

    beforeEach(function () {
        restore = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]))
        Object.assign(process.env, env)
        resetValidatedEnvForTests()
        setMailWrapperForTests(new FakeMailWrapper())
    })

    afterEach(function () {
        for (const [name, value] of Object.entries(restore)) {
            if (value === undefined) delete process.env[name]
            else process.env[name] = value
        }
        resetValidatedEnvForTests()
        setMailWrapperForTests(undefined)
    })

    it("createTestUser returns a signed-in user whose token requireUser accepts, with a password and a sign-in link", async function () {
        const made = await auth.createTestUser({ email: "rider@example.com" })
        expect(made.email).to.equal("rider@example.com")
        expect(made.password).to.be.a("string").with.length.greaterThan(7)
        expect(made.refreshToken).to.be.a("string")
        expect(made.signInUrl).to.match(
            /^https:\/\/app\.example\.test\/auth\/confirm\?token=|\/confirm\?token=/,
        )

        const caller = await auth.requireUser(requestWith(made.token))
        expect(caller).to.deep.include({ userId: made.userId, email: made.email, isGuest: false })
        expect(caller.accountId).to.be.a("string")
        expect(caller.authSubject).to.match(/^auid_/)

        const viaLink = await auth.requireUser(requestWith(await redeem(made.signInUrl)))
        expect(viaLink.userId).to.equal(made.userId)
        const signedIn = await builtinAuthService.signInWithPassword({
            email: made.email,
            password: made.password!,
        })
        expect(signedIn.kind).to.equal("session")
    })

    it("createTestUser is idempotent for a test address: the same user, a fresh session, a link and the new password", async function () {
        const first = await auth.createTestUser({ email: "rider@example.com", password: "first-password" })
        const second = await auth.createTestUser({ email: "rider@example.com", password: "second-password" })
        expect(second.userId).to.equal(first.userId)
        expect(second.token).to.not.equal(first.token)
        expect(second.signInUrl).to.not.equal(first.signInUrl)
        const signedIn = await builtinAuthService.signInWithPassword({
            email: "rider@example.com",
            password: "second-password",
        })
        expect(signedIn.kind).to.equal("session")
    })

    it("createTestUser never takes over an existing account at a real address", async function () {
        const email = `owner-${Date.now()}@gmail.com`
        await builtinAuthService.createConfirmedTestUser({ email, password: "owner-password" })
        await expect(auth.createTestUser({ email })).to.be.rejectedWith("not a test address")
        const fresh = await auth.createTestUser({ email: `new-${Date.now()}@gmail.com` })
        expect(fresh.signInUrl).to.include("token=")
    })

    it("createTestUser with the password method off: password null, and passing one is FAILED_PRECONDITION naming authMethods", async function () {
        await withEnv({ AUTH_METHODS: "email-code" }, async () => {
            const made = await auth.createTestUser({ email: "nopass@example.com" })
            expect(made.password).to.equal(null)
            expect((await auth.requireUser(requestWith(await redeem(made.signInUrl)))).userId).to.equal(
                made.userId,
            )
            await expect(
                auth.createTestUser({ email: "nopass2@example.com", password: "a-strong-password" }),
            ).to.be.rejectedWith("authMethods")
        })
    })

    it("createTestUser and createSignInLink refuse production", async function () {
        await withEnv({ DEPLOY_POSTURE: "prod" }, async () => {
            await expect(auth.createTestUser({ email: "rider@example.com" })).to.be.rejectedWith(
                "only be created on development",
            )
            await expect(auth.createSignInLink({ email: "rider@example.com" })).to.be.rejectedWith(
                "only be created on development",
            )
        })
    })

    it("createSignInLink: existing test accounts only, redirect carried, ttl capped at an hour", async function () {
        await auth.createTestUser({ email: "linked@example.com" })
        const link = await auth.createSignInLink({
            email: "linked@example.com",
            redirectTo: "https://app.example.test/runs",
        })
        expect(new URL(link).searchParams.get("redirect_to")).to.equal("https://app.example.test/runs")
        await redeem(link)
        await expect(redeem(link), "single use").to.be.rejectedWith("Invalid or expired")
        await expect(auth.createSignInLink({ email: "missing@example.com" })).to.be.rejectedWith("No account")
        await expect(auth.createSignInLink({ email: "someone@gmail.com" })).to.be.rejectedWith(
            "only for test addresses",
        )
        await expect(
            auth.createSignInLink({ email: "linked@example.com", ttlSeconds: 7200 }),
        ).to.be.rejectedWith("ttlSeconds")
    })

    it("requireUser: 401 without or with a bad token; guests pass unless guests: false", async function () {
        await expect(auth.requireUser(requestWith())).to.be.rejectedWith("Sign in first")
        await expect(auth.requireUser(requestWith("not-a-token"))).to.be.rejected
        expect(await auth.optionalUser(requestWith())).to.equal(undefined)

        const guest = await builtinAuthService.signInAnonymously()
        const caller = await auth.requireUser(requestWith(guest.accessToken))
        expect(caller.isGuest).to.equal(true)
        await expect(auth.requireUser(requestWith(guest.accessToken), { guests: false })).to.be.rejectedWith(
            "Sign in with an account",
        )
    })

    it("siteUrl joins a path onto the app's site", function () {
        expect(siteUrl("/runs/1")).to.equal("https://app.example.test/runs/1")
        expect(siteUrl("runs")).to.equal("https://app.example.test/runs")
    })

    it("stays a seam: at most 150 lines and 6,000 characters", function () {
        const source = readFileSync(new URL("../../src/Services/Identity/Auth.ts", import.meta.url), "utf8")
        expect(source.split("\n").length, "lines").to.be.at.most(150)
        expect(source.length, "characters").to.be.at.most(6000)
    })
})
