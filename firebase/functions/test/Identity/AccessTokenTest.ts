import { createHash } from "node:crypto"
import { expect } from "chai"
import * as sinon from "sinon"
import { asc, eq } from "drizzle-orm"
import { decodeJwt } from "jose"
import { GqlUser } from "../../generated/GraphqlResolverTypes.js"
import { accessTokenEventsTable, accessTokensTable } from "../../src/Data/Identity/AccessToken.js"
import { authEmailCodesTable } from "../../src/Data/Identity/AuthEmailCode.js"
import { authRefreshTokensTable } from "../../src/Data/Identity/AuthRefreshToken.js"
import { authSessionsTable } from "../../src/Data/Identity/AuthSession.js"
import { usersTable } from "../../src/Data/Identity/User.js"
import { identityDb } from "../../src/Data/IdentityDatabase.js"
import { FakeMailWrapper, setMailWrapperForTests } from "../../src/DependencyWrappers/MailWrapper/index.js"
import { accessTokenService } from "../../src/Services/Identity/AccessTokenService.js"
import { builtinAuthService } from "../../src/Services/Identity/BuiltinAuth/BuiltinAuthService.js"
import { operatorService } from "../../src/Services/Identity/OperatorService.js"
import { resetTokenVerifierForTests } from "../../src/Services/Identity/TokenVerifier.js"
import { principalService } from "../../src/Services/Identity/PrincipalService.js"
import {
    requestClientFor,
    resetRouterClientIpReportsForTests,
    routerClientIp,
    trustedClientIp,
    USER_AGENT_MAX_LENGTH,
} from "../../src/Services/Identity/RequestClient.js"
import { userService } from "../../src/Services/Identity/UserService.js"
import { Principal } from "../../src/Utils/Principal.js"
import { RpcError } from "../../src/Utils/RpcError.js"
import { buildCreateProjectInput } from "../Utils/Factories/ProjectFactory.js"
import { newIdempotencyKey, randomEmail } from "../Utils/Factories/RandomValues.js"
import { buildCreateUserFields, buildCreateUserInput } from "../Utils/Factories/UserFactory.js"
import { asUser, executeGql } from "../Utils/Gql/GqlUtils.js"
import { addDefaults } from "../Utils/TestContext.js"

const createMutation = `mutation($input: CreateAccessTokenInput!) {
    createAccessToken(input: $input) {
        secret
        accessToken { id name displayPrefix readOnly operator status expiresTime lastUsedTime }
    }
}`
const revokeMutation = `mutation($input: RevokeAccessTokenInput!) { revokeAccessToken(input: $input) { id status revokedTime } }`
const listQuery = `query { accessTokens { id name status } }`
const currentUserQuery = `query { currentUser { id email account { id } } }`
const updateUserMutation = `mutation($input: UpdateUserInput!) { updateUser(input: $input) { id displayName } }`
const usersQuery = `query($input: UserConnectionInput!) { users(input: $input) { nodes { id } } }`
const page = { pagination: { first: 50 }, sort: [] }

interface Outcome {
    code: string
    data?: Record<string, unknown> | null
}

/** Runs an operation and reports "OK" or the error code (gate refusals throw). */
async function outcome(
    context: Mocha.Context,
    principal: Principal | null,
    query: string,
    variables: Record<string, unknown> = {},
): Promise<Outcome> {
    try {
        const response = await executeGql(context.apolloServer, query, variables, principal)
        if (response.body.kind !== "single") throw new Error("Unexpected incremental response.")
        const { errors, data } = response.body.singleResult
        if (errors !== undefined && errors.length > 0) {
            return { code: String(errors[0].extensions?.code) }
        }
        return { code: "OK", data }
    } catch (error) {
        if (error instanceof RpcError) return { code: error.status }
        throw error
    }
}

/** The principal a request with `Authorization: Bearer <secret>` gets at the GraphQL endpoint. */
async function bearer(
    secret: string,
    client?: { ip: string | null; userAgent: string | null },
): Promise<Principal> {
    const principal = await principalService.principalFromAuthorizationHeader(`Bearer ${secret}`, {
        readOnlyEnforced: true,
        client,
    })
    return principal!
}

/** Like a real request: authentication then the operation; reports the code of whichever refused. */
async function withToken(
    context: Mocha.Context,
    secret: string,
    query: string,
    variables: Record<string, unknown> = {},
): Promise<Outcome> {
    let principal: Principal
    try {
        principal = await bearer(secret)
    } catch (error) {
        if (error instanceof RpcError) return { code: error.status }
        throw error
    }
    return await outcome(context, principal, query, variables)
}

interface Created {
    secret: string
    accessToken: {
        id: string
        name: string
        displayPrefix: string
        readOnly: boolean
        operator: boolean
        status: string
    }
}

async function createToken(
    context: Mocha.Context,
    principal: Principal,
    input: Record<string, unknown> = {},
): Promise<Created> {
    const result = await outcome(context, principal, createMutation, { input: { name: "script", ...input } })
    expect(result.code, "createAccessToken").to.equal("OK")
    return result.data!.createAccessToken as Created
}

describe("Personal access tokens", function () {
    let owner: GqlUser
    let stranger: GqlUser

    beforeEach(async function () {
        await addDefaults(this, ["account", "user", "project"])
        owner = this.defaults.user!
        const otherAccount = await this.identityHelper.createAndGetAccount()
        stranger = await this.identityHelper.createAndGetUser(
            buildCreateUserInput({ fields: buildCreateUserFields({ accountId: otherAccount.id }) }),
        )
    })

    describe("minting", function () {
        it("returns an sbat_ secret once and stores only its SHA-256", async function () {
            const created = await createToken(this, asUser(owner), { name: "nightly export" })
            expect(created.secret).to.match(/^sbat_[A-Za-z0-9_-]{43}$/)
            expect(created.accessToken.displayPrefix).to.equal(created.secret.slice(0, 9))
            expect(created.accessToken.status).to.equal("ACTIVE")

            const [row] = await identityDb
                .select()
                .from(accessTokensTable)
                .where(eq(accessTokensTable.id, created.accessToken.id))
            expect(row.tokenHash).to.equal(createHash("sha256").update(created.secret).digest("hex"))
            expect(JSON.stringify(row)).to.not.contain(created.secret)

            // Listing never shows the secret again.
            const listed = await outcome(this, asUser(owner), listQuery)
            expect(JSON.stringify(listed.data)).to.not.contain(created.secret)
            expect((listed.data!.accessTokens as { id: string }[]).map((t) => t.id)).to.deep.equal([
                created.accessToken.id,
            ])
        })

        it("defaults to 90 days and refuses more than 365", async function () {
            const created = await outcome(this, asUser(owner), createMutation, { input: { name: "default" } })
            const expires = new Date(
                (created.data!.createAccessToken as { accessToken: { expiresTime: string } }).accessToken
                    .expiresTime,
            )
            const days = (expires.getTime() - Date.now()) / (24 * 60 * 60 * 1000)
            expect(days).to.be.within(89.9, 90.1)

            const tooLong = await outcome(this, asUser(owner), createMutation, {
                input: { name: "forever", expiresInDays: 366 },
            })
            expect(tooLong.code).to.equal("INVALID_ARGUMENT")
            const blank = await outcome(this, asUser(owner), createMutation, { input: { name: "  " } })
            expect(blank.code).to.equal("INVALID_ARGUMENT")
        })

        it("refuses guests and anonymous callers", async function () {
            const guest = await outcome(this, { ...asUser(owner), isGuest: true }, createMutation, {
                input: { name: "guest" },
            })
            expect(guest.code).to.equal("PERMISSION_DENIED")
            const anonymous = await outcome(this, null, createMutation, { input: { name: "anon" } })
            expect(anonymous.code).to.equal("UNAUTHENTICATED")
        })

        it("refuses minting with an access token", async function () {
            const created = await createToken(this, asUser(owner))
            const chained = await withToken(this, created.secret, createMutation, {
                input: { name: "child" },
            })
            expect(chained.code).to.equal("PERMISSION_DENIED")
        })

        it("writes a CREATED audit row", async function () {
            const created = await createToken(this, asUser(owner), { readOnly: true })
            const events = await eventsOf(created.accessToken.id)
            expect(events.map((e) => e.event)).to.deep.equal(["CREATED"])
            expect(events[0].userId).to.equal(owner.id)
            expect(events[0].actorUserId).to.equal(owner.id)
            expect(events[0].detail).to.contain("read-only")
        })
    })

    describe("access rules apply to token requests unchanged", function () {
        it("runs as the token's user (ownData)", async function () {
            const created = await createToken(this, asUser(owner))
            const result = await withToken(this, created.secret, currentUserQuery)
            expect(result.code).to.equal("OK")
            const me = result.data!.currentUser as GqlUser
            expect(me.id).to.equal(owner.id)
            expect(me.account?.id).to.equal(this.defaults.account!.id)
        })

        it("cannot change another user or read across users (memberOnly, operatorOnly)", async function () {
            const created = await createToken(this, asUser(stranger))
            const update = await withToken(this, created.secret, updateUserMutation, {
                input: {
                    objectId: owner.id,
                    idempotencyKey: newIdempotencyKey(),
                    fields: { displayName: "x" },
                },
            })
            expect(update.code).to.equal("PERMISSION_DENIED")
            const users = await withToken(this, created.secret, usersQuery, { input: { connection: page } })
            expect(users.code).to.equal("PERMISSION_DENIED")
        })

        it("sees only the projects its user is a member of", async function () {
            const strangerProject = await this.projectHelper.createProject(
                buildCreateProjectInput(),
                stranger,
            )
            const created = await createToken(this, asUser(stranger))
            const project = `query($id: Id!) { project(id: $id) { id } }`
            const own = await withToken(this, created.secret, project, { id: strangerProject.id })
            expect(own.code).to.equal("OK")
            const other = await withToken(this, created.secret, project, { id: this.defaults.project!.id })
            expect(other.code).to.equal("PERMISSION_DENIED")
        })

        it("lists and revokes only the caller's own tokens", async function () {
            const ownerToken = await createToken(this, asUser(owner))
            await createToken(this, asUser(stranger))
            const listed = await outcome(this, asUser(stranger), listQuery)
            expect((listed.data!.accessTokens as { id: string }[]).map((t) => t.id)).to.not.include(
                ownerToken.accessToken.id,
            )
            const revoke = await outcome(this, asUser(stranger), revokeMutation, {
                input: { objectId: ownerToken.accessToken.id },
            })
            expect(revoke.code).to.equal("NOT_FOUND")
            expect((await withToken(this, ownerToken.secret, currentUserQuery)).code).to.equal("OK")
        })
    })

    describe("read-only tokens", function () {
        it("answer queries and refuse every mutation", async function () {
            const created = await createToken(this, asUser(owner), { readOnly: true })
            expect(created.accessToken.readOnly).to.equal(true)
            expect((await withToken(this, created.secret, currentUserQuery)).code).to.equal("OK")
            const update = await withToken(this, created.secret, updateUserMutation, {
                input: {
                    objectId: owner.id,
                    idempotencyKey: newIdempotencyKey(),
                    fields: { displayName: "x" },
                },
            })
            expect(update.code).to.equal("PERMISSION_DENIED")
            // Not even revoking itself.
            const revoke = await withToken(this, created.secret, revokeMutation, {
                input: { objectId: created.accessToken.id },
            })
            expect(revoke.code).to.equal("PERMISSION_DENIED")
        })

        it("are refused by callers that do not enforce read-only", async function () {
            const created = await createToken(this, asUser(owner), { readOnly: true })
            await expectRefused(
                principalService.principalFromAuthorizationHeader(`Bearer ${created.secret}`),
                "PERMISSION_DENIED",
            )
            // A read-write token is accepted there.
            const writable = await createToken(this, asUser(owner))
            const principal = await principalService.principalFromAuthorizationHeader(
                `Bearer ${writable.secret}`,
            )
            expect(principal!.userId).to.equal(owner.id)
        })
    })

    describe("refusals", function () {
        it("refuses a revoked token and audits the revocation", async function () {
            const created = await createToken(this, asUser(owner))
            const revoked = await outcome(this, asUser(owner), revokeMutation, {
                input: { objectId: created.accessToken.id },
            })
            expect(revoked.code).to.equal("OK")
            expect((revoked.data!.revokeAccessToken as { status: string }).status).to.equal("REVOKED")
            expect((await withToken(this, created.secret, currentUserQuery)).code).to.equal("UNAUTHENTICATED")
            const events = await eventsOf(created.accessToken.id)
            expect(events.map((e) => e.event)).to.have.members(["CREATED", "REVOKED"])
            expect(events.find((e) => e.event === "REVOKED")!.detail).to.equal("USER")
        })

        it("refuses an expired token", async function () {
            const created = await createToken(this, asUser(owner), { expiresInDays: 1 })
            await identityDb
                .update(accessTokensTable)
                .set({ expiresAt: new Date(Date.now() - 1000) })
                .where(eq(accessTokensTable.id, created.accessToken.id))
            expect((await withToken(this, created.secret, currentUserQuery)).code).to.equal("UNAUTHENTICATED")
            const listed = await outcome(this, asUser(owner), listQuery)
            expect((listed.data!.accessTokens as { status: string }[])[0].status).to.equal("EXPIRED")
        })

        it("refuses an unknown or altered secret", async function () {
            const created = await createToken(this, asUser(owner))
            const altered = created.secret.slice(0, -1) + (created.secret.endsWith("A") ? "B" : "A")
            expect((await withToken(this, altered, currentUserQuery)).code).to.equal("UNAUTHENTICATED")
            expect((await withToken(this, "sbat_nope", currentUserQuery)).code).to.equal("UNAUTHENTICATED")
        })

        it("refuses a token whose user is disabled", async function () {
            const created = await createToken(this, asUser(stranger))
            await identityDb
                .update(usersTable)
                .set({ status: "DISABLED" })
                .where(eq(usersTable.id, stranger.id))
            expect((await withToken(this, created.secret, currentUserQuery)).code).to.equal("UNAUTHENTICATED")
        })
    })

    describe("test personas", function () {
        it("keep the persona on development and are refused where test sessions are not honoured", async function () {
            const persona: Principal = {
                ...asUser(stranger),
                testSession: { persona: "member", roles: ["member"] },
            }
            const created = await createToken(this, persona)
            const principal = await bearer(created.secret)
            expect(principal.testSession).to.deep.equal({ persona: "member", roles: ["member"] })

            const originalPosture = process.env.DEPLOY_POSTURE
            process.env.DEPLOY_POSTURE = "prod"
            try {
                expect((await withToken(this, created.secret, currentUserQuery)).code).to.equal(
                    "UNAUTHENTICATED",
                )
            } finally {
                if (originalPosture === undefined) delete process.env.DEPLOY_POSTURE
                else process.env.DEPLOY_POSTURE = originalPosture
            }
        })
    })

    describe("test persona limits", function () {
        const persona = (user: GqlUser, roles: string[]): Principal => ({
            ...asUser(user),
            testSession: { persona: "member", roles },
        })
        const daysOf = (created: Outcome): number => {
            const expires = (created.data!.createAccessToken as { accessToken: { expiresTime: string } })
                .accessToken.expiresTime
            return Math.round((new Date(expires).getTime() - Date.now()) / (24 * 60 * 60 * 1000))
        }

        it("last 7 days by default and at most", async function () {
            const byDefault = await outcome(this, persona(stranger, []), createMutation, {
                input: { name: "p" },
            })
            expect(byDefault.code).to.equal("OK")
            expect(daysOf(byDefault)).to.equal(7)
            const tooLong = await outcome(this, persona(stranger, []), createMutation, {
                input: { name: "p", expiresInDays: 8 },
            })
            expect(tooLong.code).to.equal("INVALID_ARGUMENT")
        })

        it("last 1 day when the persona is an operator", async function () {
            const byDefault = await outcome(this, persona(stranger, ["operator"]), createMutation, {
                input: { name: "p", operator: true },
            })
            expect(byDefault.code).to.equal("OK")
            expect(daysOf(byDefault)).to.equal(1)
            const tooLong = await outcome(this, persona(stranger, ["operator"]), createMutation, {
                input: { name: "p", expiresInDays: 2 },
            })
            expect(tooLong.code).to.equal("INVALID_ARGUMENT")
        })
    })

    describe("auditing use", function () {
        it("stamps last use and writes at most one USED row per interval", async function () {
            const created = await createToken(this, asUser(owner))
            await withToken(this, created.secret, currentUserQuery)
            await withToken(this, created.secret, currentUserQuery)
            const events = await eventsOf(created.accessToken.id)
            expect(events.map((e) => e.event)).to.have.members(["CREATED", "USED"])
            const listed = await outcome(this, asUser(owner), `query { accessTokens { lastUsedTime } }`)
            expect((listed.data!.accessTokens as { lastUsedTime: string | null }[])[0].lastUsedTime).to.be.a(
                "string",
            )
        })

        it("records the caller's IP and User-Agent on the token and the USED row", async function () {
            const created = await createToken(this, asUser(owner))
            const longAgent = `nightly-export/1.0 ${"x".repeat(400)}`
            const client = requestClientFor(
                {
                    headers: {
                        // The caller wrote the first entry; the front end appended the second.
                        "x-forwarded-for": "198.51.100.66, 203.0.113.7",
                        "user-agent": longAgent,
                    },
                    socket: { remoteAddress: "10.0.0.1" },
                },
                {},
            )
            await bearer(created.secret, client)
            // A second use inside the interval records nothing new.
            await bearer(created.secret, { ip: "192.0.2.99", userAgent: "other/1" })

            const used = (await eventsOf(created.accessToken.id)).filter((e) => e.event === "USED")
            expect(used).to.have.length(1)
            expect(used[0].ip).to.equal("203.0.113.7")
            expect(used[0].userAgent).to.have.length(USER_AGENT_MAX_LENGTH)
            expect(used[0].userAgent!.startsWith("nightly-export/1.0 ")).to.equal(true)

            const listed = await outcome(
                this,
                asUser(owner),
                `query { accessTokens { id lastUsedIp lastUsedUserAgent } }`,
            )
            const row = (
                listed.data!.accessTokens as { id: string; lastUsedIp: string; lastUsedUserAgent: string }[]
            ).find((t) => t.id === created.accessToken.id)!
            expect(row.lastUsedIp).to.equal("203.0.113.7")
            expect(row.lastUsedUserAgent).to.equal(used[0].userAgent)
        })

        it("updates where it was used once the interval has passed", async function () {
            const created = await createToken(this, asUser(owner))
            await bearer(created.secret, { ip: "203.0.113.7", userAgent: "first/1" })
            await identityDb
                .update(accessTokensTable)
                .set({ lastUsedAt: new Date(Date.now() - 16 * 60 * 1000) })
                .where(eq(accessTokensTable.id, created.accessToken.id))
            await bearer(created.secret, { ip: "192.0.2.10", userAgent: "second/2" })
            const [token] = await identityDb
                .select()
                .from(accessTokensTable)
                .where(eq(accessTokensTable.id, created.accessToken.id))
            expect(token.lastUsedIp).to.equal("192.0.2.10")
            expect(token.lastUsedUserAgent).to.equal("second/2")
            const used = (await eventsOf(created.accessToken.id)).filter((e) => e.event === "USED")
            expect(used.map((e) => e.ip)).to.deep.equal(["203.0.113.7", "192.0.2.10"])
        })
    })

    describe("trusted client IP", function () {
        const request = (forwarded: string | undefined, socket = "::ffff:10.1.2.3") => ({
            headers: forwarded === undefined ? {} : { "x-forwarded-for": forwarded },
            socket: { remoteAddress: socket },
        })

        it("takes the rightmost X-Forwarded-For entry by default, never a caller-written one", function () {
            expect(trustedClientIp(request("1.1.1.1, 203.0.113.7"), {})).to.equal("203.0.113.7")
            expect(trustedClientIp(request("203.0.113.7"), {})).to.equal("203.0.113.7")
        })

        it("skips one entry per TRUSTED_PROXY_HOPS", function () {
            const env = { TRUSTED_PROXY_HOPS: "1" }
            expect(trustedClientIp(request("1.1.1.1, 203.0.113.7, 35.191.0.1"), env)).to.equal("203.0.113.7")
            // Too short to hold a trusted client entry: the socket peer.
            expect(trustedClientIp(request("35.191.0.1"), env)).to.equal("10.1.2.3")
        })

        // The site router's signed client IP. Same test vector as the
        // platform's SiteRouter/tests/api-proxy.test.mjs.
        const ROUTER_KEY = "m-MthBAOjh9y4dHarkwRzzucUFAZ35jGU96EyliKZnk" // gitleaks:allow (public test vector)
        const ROUTER_SIGNATURE = "v1=SQMhZB5GH-DeYlDB3s3NWUxiBVVZDs9kXpkaXL1-Y5E"
        const routed = (ip: string, signature: string, forwarded = "203.0.113.7, 35.191.0.1") => ({
            headers: {
                "x-forwarded-for": forwarded,
                "x-spaceboy-client-ip": ip,
                "x-spaceboy-client-ip-signature": signature,
            },
        })

        it("prefers the IP the site router signed for this environment", function () {
            const env = { SERVING_CLIENT_IP_KEY: ROUTER_KEY }
            expect(routerClientIp(routed("203.0.113.7", ROUTER_SIGNATURE), env)).to.equal("203.0.113.7")
            expect(trustedClientIp(routed("203.0.113.7", ROUTER_SIGNATURE), env)).to.equal("203.0.113.7")
        })

        it("ignores an unsigned, forged or other-environment router IP and falls back to X-Forwarded-For", function () {
            const env = { SERVING_CLIENT_IP_KEY: ROUTER_KEY }
            // A different IP under a real signature, a forged signature, and
            // a signature from another environment's key.
            expect(trustedClientIp(routed("6.6.6.6", ROUTER_SIGNATURE), env)).to.equal("35.191.0.1")
            expect(trustedClientIp(routed("203.0.113.7", "v1=forged"), env)).to.equal("35.191.0.1")
            const otherEnv = { SERVING_CLIENT_IP_KEY: "another-environment-key" }
            expect(trustedClientIp(routed("203.0.113.7", ROUTER_SIGNATURE), otherEnv)).to.equal("35.191.0.1")
            // No key (local, or a platform that does not sign): never believed.
            expect(routerClientIp(routed("203.0.113.7", ROUTER_SIGNATURE), {})).to.equal(null)
            // Repeated headers are not a single signed value.
            const doubled = {
                headers: {
                    "x-spaceboy-client-ip": ["203.0.113.7", "6.6.6.6"],
                    "x-spaceboy-client-ip-signature": ROUTER_SIGNATURE,
                },
            }
            expect(routerClientIp(doubled, env)).to.equal(null)
        })

        it("logs each router outcome once, with no IP, key or signature", function () {
            resetRouterClientIpReportsForTests()
            const info = sinon.stub(console, "info")
            const warn = sinon.stub(console, "warn")
            try {
                const env = { SERVING_CLIENT_IP_KEY: ROUTER_KEY }
                for (let i = 0; i < 3; i += 1) {
                    routerClientIp(routed("203.0.113.7", ROUTER_SIGNATURE), env)
                    routerClientIp(routed("203.0.113.7", "v1=forged"), env)
                    routerClientIp(routed("203.0.113.7", ROUTER_SIGNATURE), {})
                    // Unsigned (direct) requests log nothing.
                    routerClientIp({ headers: { "x-forwarded-for": "203.0.113.7" } }, env)
                }
                expect(info.args.map((args) => args[0])).to.deep.equal([
                    JSON.stringify({ event: "client_ip.router_signature_verified" }),
                ])
                expect(warn.args.map((args) => args[0])).to.deep.equal([
                    JSON.stringify({ event: "client_ip.router_signature_invalid" }),
                    JSON.stringify({ event: "client_ip.router_key_missing" }),
                ])
            } finally {
                info.restore()
                warn.restore()
                resetRouterClientIpReportsForTests()
            }
        })

        it("falls back to the socket peer and drops what is not an address", function () {
            expect(trustedClientIp(request(undefined), {})).to.equal("10.1.2.3")
            expect(trustedClientIp(request("<script>"), {})).to.equal(null)
            expect(requestClientFor({ headers: {} }, {})).to.deep.equal({ ip: null, userAgent: null })
        })

        it("strips control and bidi characters from the User-Agent", function () {
            const client = requestClientFor(
                { headers: { "user-agent": "evil\u202egnp.exe\u0007tool/1" } },
                {},
            )
            expect(client.userAgent).to.equal("evil gnp.exe tool/1")
        })
    })

    describe("the operator role", function () {
        let originalOperators: string | undefined
        beforeEach(function () {
            originalOperators = process.env.OPERATOR_EMAILS
            process.env.OPERATOR_EMAILS = owner.email
        })
        afterEach(function () {
            process.env.OPERATOR_EMAILS = originalOperators
        })

        it("is not carried by an ordinary token, even an operator's", async function () {
            // The owner is an operator in a session...
            expect(
                (await outcome(this, asUser(owner), usersQuery, { input: { connection: page } })).code,
            ).to.equal("OK")
            // ...but not through a token minted without operator: true.
            const created = await createToken(this, asUser(owner))
            expect(created.accessToken.operator).to.equal(false)
            const users = await withToken(this, created.secret, usersQuery, { input: { connection: page } })
            expect(users.code).to.equal("PERMISSION_DENIED")
        })

        it("is carried by an operator token minted by an operator, while they stay one", async function () {
            const created = await createToken(this, asUser(owner), { operator: true })
            expect(created.accessToken.operator).to.equal(true)
            expect(
                (await withToken(this, created.secret, usersQuery, { input: { connection: page } })).code,
            ).to.equal("OK")
            process.env.OPERATOR_EMAILS = ""
            expect(
                (await withToken(this, created.secret, usersQuery, { input: { connection: page } })).code,
            ).to.equal("PERMISSION_DENIED")
        })

        it("cannot be minted by a non-operator", async function () {
            const result = await outcome(this, asUser(stranger), createMutation, {
                input: { name: "escalate", operator: true },
            })
            expect(result.code).to.equal("PERMISSION_DENIED")
        })
    })

    describe("operator limit even with a customised OperatorService", function () {
        it("a non-operator token is refused operator-only fields and operator powers in services", async function () {
            const created = await createToken(this, asUser(stranger))
            // Simulate a project whose OperatorService.ts forgot the token rule.
            sinon.stub(operatorService, "isOperator").resolves(true)
            const users = await withToken(this, created.secret, usersQuery, { input: { connection: page } })
            expect(users.code).to.equal("PERMISSION_DENIED")
            // Layer 2 (context.actor().isOperator): changing another user needs an operator.
            const update = await withToken(this, created.secret, updateUserMutation, {
                input: {
                    objectId: owner.id,
                    idempotencyKey: newIdempotencyKey(),
                    fields: { displayName: "x" },
                },
            })
            expect(update.code).to.equal("PERMISSION_DENIED")
            // The session itself is still an operator under that customisation.
            expect(
                (await outcome(this, asUser(stranger), usersQuery, { input: { connection: page } })).code,
            ).to.equal("OK")
        })
    })

    describe("creation notice", function () {
        let mail: FakeMailWrapper
        let previousBase: string | undefined
        beforeEach(function () {
            mail = new FakeMailWrapper()
            setMailWrapperForTests(mail)
            previousBase = process.env.APP_BASE_URL
            process.env.APP_BASE_URL = "https://app.example.test"
        })
        afterEach(function () {
            setMailWrapperForTests(undefined)
            if (previousBase === undefined) delete process.env.APP_BASE_URL
            else process.env.APP_BASE_URL = previousBase
        })

        it("emails the user whenever a token is created, without the secret", async function () {
            const created = await createToken(this, asUser(owner), { name: "Nightly export", readOnly: true })
            const message = mail.lastMessageTo(owner.email)
            expect(message, "expected a notice email").to.not.equal(undefined)
            expect(message!.subject).to.contain("access token")
            expect(message!.html).to.contain("Nightly export")
            expect(message!.html).to.contain("read-only")
            expect(message!.html).to.contain("https://app.example.test/settings")
            expect(message!.html + message!.text).to.not.contain(created.secret)
        })
    })

    describe("independence from the refresh-token family", function () {
        let mail: FakeMailWrapper
        let originalJwtSecret: string | undefined
        before(function () {
            originalJwtSecret = process.env.AUTH_JWT_SECRET
            process.env.AUTH_JWT_SECRET = "bb".repeat(32)
        })
        after(function () {
            if (originalJwtSecret === undefined) delete process.env.AUTH_JWT_SECRET
            else process.env.AUTH_JWT_SECRET = originalJwtSecret
            setMailWrapperForTests(undefined)
        })
        beforeEach(function () {
            mail = new FakeMailWrapper()
            setMailWrapperForTests(mail)
        })

        async function signIn(email: string) {
            await builtinAuthService.sendSignInCode(email, "https://app.example.test")
            const code = mail.lastMessageTo(email)!.html.match(/>(\d{6})</)![1]
            const result = await builtinAuthService.verifyEmailCode({
                email,
                code,
                purposes: ["SIGN_IN", "SIGN_UP"],
            })
            if (result.kind !== "session") throw new Error("expected a session")
            const user = await userService.getUserByEmail(email)
            const identitySubject = user!.authSubject!
            // The session's `sid`, as the session JWT's principal carries it.
            const sessionId = decodeJwt(result.session.accessToken).sid as string
            const principal: Principal = { authSubject: identitySubject, email, userId: user!.id, sessionId }
            return { session: result.session, principal, user: user! }
        }

        /** The principal the session's own access JWT gets (it carries the session's `sid`). */
        async function sessionPrincipal(accessToken: string): Promise<Principal> {
            const previousMode = process.env.AUTH_MODE
            process.env.AUTH_MODE = "builtin"
            resetTokenVerifierForTests()
            try {
                return (await principalService.principalFromAuthorizationHeader(`Bearer ${accessToken}`))!
            } finally {
                if (previousMode === undefined) delete process.env.AUTH_MODE
                else process.env.AUTH_MODE = previousMode
                resetTokenVerifierForTests()
            }
        }

        /** A second sign-in of the same person (another device): a separate session. */
        async function signInAgain(email: string) {
            // Past the one-code-a-minute throttle.
            await identityDb
                .update(authEmailCodesTable)
                .set({ rowCreatedAt: new Date(Date.now() - 2 * 60 * 1000) })
                .where(eq(authEmailCodesTable.email, email))
            await builtinAuthService.sendSignInCode(email, "https://app.example.test")
            const code = mail.lastMessageTo(email)!.html.match(/>(\d{6})</)![1]
            const result = await builtinAuthService.verifyEmailCode({ email, code, purposes: ["SIGN_IN"] })
            if (result.kind !== "session") throw new Error("expected a session")
            return result.session
        }

        it("using a token from many processes never touches the user's sessions", async function () {
            const { session, principal, user } = await signIn(randomEmail())
            const created = await createToken(this, principal)
            // Ten concurrent "processes" share the token.
            const results = await Promise.all(
                Array.from({ length: 10 }, () => withToken(this, created.secret, currentUserQuery)),
            )
            expect(results.map((r) => r.code)).to.deep.equal(Array(10).fill("OK"))
            expect(results.every((r) => (r.data!.currentUser as GqlUser).id === user.id)).to.equal(true)
            // The user's session family is untouched: its refresh token still rotates.
            const rotated = await builtinAuthService.refreshSession(session.refreshToken)
            expect(rotated.refreshToken).to.be.a("string")
            // And the token keeps working after the rotation.
            expect((await withToken(this, created.secret, currentUserQuery)).code).to.equal("OK")
        })

        it("a token is not a refresh token: presenting it to refresh fails without signing anyone out", async function () {
            const { session, principal } = await signIn(randomEmail())
            const created = await createToken(this, principal)
            await expectRefused(builtinAuthService.refreshSession(created.secret), "UNAUTHENTICATED")
            await expectRefused(builtinAuthService.refreshSession(created.secret), "UNAUTHENTICATED")
            expect((await builtinAuthService.refreshSession(session.refreshToken)).refreshToken).to.be.a(
                "string",
            )
            expect((await withToken(this, created.secret, currentUserQuery)).code).to.equal("OK")
        })

        it("a token with no recorded session dies with the user's sessions when refresh-token theft is detected", async function () {
            const { session, principal } = await signIn(randomEmail())
            // Minted with a principal that names no session (as before sessions were recorded).
            const created = await createToken(this, principal)
            await builtinAuthService.refreshSession(session.refreshToken)
            // Replaying the spent refresh token is treated as theft.
            await expectRefused(builtinAuthService.refreshSession(session.refreshToken), "UNAUTHENTICATED")
            expect((await withToken(this, created.secret, currentUserQuery)).code).to.equal("UNAUTHENTICATED")
            const events = await eventsOf(created.accessToken.id)
            const revoked = events.filter((e) => e.event === "REVOKED")
            expect(revoked).to.have.length(1)
            expect(revoked[0].detail).to.equal("SESSIONS_REVOKED")
            expect(revoked[0].actorUserId).to.equal(null)
        })

        it("records the minting session and keeps it across refreshes", async function () {
            const { session } = await signIn(randomEmail())
            const sessionId = session.refreshToken.split(".")[0]
            const principal = await sessionPrincipal(session.accessToken)
            expect(principal.sessionId).to.equal(sessionId)
            const created = await createToken(this, principal)
            const [row] = await identityDb
                .select()
                .from(accessTokensTable)
                .where(eq(accessTokensTable.id, created.accessToken.id))
            expect(row.mintedSessionId).to.equal(sessionId)
            const rotated = await builtinAuthService.refreshSession(session.refreshToken)
            expect(rotated.refreshToken.split(".")[0]).to.equal(sessionId)
            expect((await sessionPrincipal(rotated.accessToken)).sessionId).to.equal(sessionId)
        })

        it("refresh-token reuse revokes only the tokens minted with that session (and unknown-session ones)", async function () {
            const email = randomEmail()
            const { session: laptop, principal: bare } = await signIn(email)
            const phone = await signInAgain(email)
            const fromLaptop = await createToken(this, await sessionPrincipal(laptop.accessToken))
            const fromPhone = await createToken(this, await sessionPrincipal(phone.accessToken))
            const unknown = await createToken(this, bare)

            // The laptop's spent refresh token is replayed (theft, or two tabs racing).
            await builtinAuthService.refreshSession(laptop.refreshToken)
            await expectRefused(builtinAuthService.refreshSession(laptop.refreshToken), "UNAUTHENTICATED")

            expect((await withToken(this, fromLaptop.secret, currentUserQuery)).code).to.equal(
                "UNAUTHENTICATED",
            )
            expect((await withToken(this, unknown.secret, currentUserQuery)).code).to.equal("UNAUTHENTICATED")
            expect((await withToken(this, fromPhone.secret, currentUserQuery)).code).to.equal("OK")
            const revoked = (await eventsOf(fromLaptop.accessToken.id)).filter((e) => e.event === "REVOKED")
            expect(revoked.map((e) => e.detail)).to.deep.equal(["SESSIONS_REVOKED"])
            // Every session is still signed out, the phone's included.
            await expectRefused(builtinAuthService.refreshSession(phone.refreshToken), "UNAUTHENTICATED")
        })

        it("a refresh token from before sessions were recorded revokes every token on reuse", async function () {
            const email = randomEmail()
            const { session, user } = await signIn(email)
            const fromSession = await createToken(this, await sessionPrincipal(session.accessToken))
            // Turn the stored token into an old-style one (no session id in it).
            const legacy = "legacy-refresh-token-without-a-session"
            await identityDb
                .update(authRefreshTokensTable)
                .set({ tokenHash: createHash("sha256").update(legacy).digest("hex") })
                .where(
                    eq(
                        authRefreshTokensTable.tokenHash,
                        createHash("sha256").update(session.refreshToken).digest("hex"),
                    ),
                )
            const rotated = await builtinAuthService.refreshSession(legacy)
            // Rotating an old-style token starts a session.
            expect(rotated.refreshToken).to.match(/^[0-9a-f-]{36}\./)
            await expectRefused(builtinAuthService.refreshSession(legacy), "UNAUTHENTICATED")
            expect((await withToken(this, fromSession.secret, currentUserQuery)).code).to.equal(
                "UNAUTHENTICATED",
            )
            expect(user.id).to.be.a("string")
        })

        it("revoke-everything events still revoke every token", async function () {
            const email = randomEmail()
            const { session, user } = await signIn(email)
            const fromSession = await createToken(this, await sessionPrincipal(session.accessToken))
            await builtinAuthService.revokeAllSessions(user.authSubject!)
            expect((await withToken(this, fromSession.secret, currentUserQuery)).code).to.equal(
                "UNAUTHENTICATED",
            )
        })

        it("revokes sessions even when revoking tokens fails", async function () {
            const { session, user } = await signIn(randomEmail())
            const rotated = await builtinAuthService.refreshSession(session.refreshToken)
            sinon
                .stub(accessTokenService, "revokeForCompromisedSession")
                .rejects(new Error("token step failed"))
            await builtinAuthService.refreshSession(session.refreshToken).catch(() => undefined)
            const live = await identityDb
                .select()
                .from(authRefreshTokensTable)
                .where(eq(authRefreshTokensTable.authSubject, user.authSubject!))
            expect(live.every((row) => row.revokedAt !== null)).to.equal(true)
            await expectRefused(builtinAuthService.refreshSession(rotated.refreshToken), "UNAUTHENTICATED")
        })

        it("revokes the user's tokens when their password changes", async function () {
            const { session, user } = await signIn(randomEmail())
            const created = await createToken(this, await sessionPrincipal(session.accessToken))
            await builtinAuthService.updatePassword(user.authSubject!, "a-brand-new-password")
            expect((await withToken(this, created.secret, currentUserQuery)).code).to.equal("UNAUTHENTICATED")
            const events = await eventsOf(created.accessToken.id)
            expect(events.find((e) => e.event === "REVOKED")!.detail).to.equal("PASSWORD_CHANGED")
        })

        describe("step-up: a recent sign-in", function () {
            let previousMode: string | undefined
            beforeEach(function () {
                previousMode = process.env.AUTH_MODE
                process.env.AUTH_MODE = "builtin"
            })
            afterEach(function () {
                process.env.AUTH_MODE = previousMode
            })

            async function signedInMinutesAgo(minutes: number) {
                const signedIn = await signIn(randomEmail())
                await identityDb
                    .update(authSessionsTable)
                    .set({ signedInAt: new Date(Date.now() - minutes * 60 * 1000) })
                    .where(eq(authSessionsTable.id, signedIn.principal.sessionId!))
                return signedIn
            }

            it("counts only the caller's own session: the owner's fresh sign-in elsewhere does not help a stale one", async function () {
                const email = randomEmail()
                const stolen = await signIn(email)
                await identityDb
                    .update(authSessionsTable)
                    .set({ signedInAt: new Date(Date.now() - 11 * 60 * 1000) })
                    .where(eq(authSessionsTable.id, stolen.principal.sessionId!))
                // The owner signs in again on another device.
                await identityDb
                    .update(authEmailCodesTable)
                    .set({ rowCreatedAt: new Date(Date.now() - 2 * 60 * 1000) })
                    .where(eq(authEmailCodesTable.email, email))
                const owner = await signIn(email)
                const refused = await outcome(this, stolen.principal, createMutation, {
                    input: { name: "rw" },
                })
                expect(refused.code).to.equal("FAILED_PRECONDITION")
                await createToken(this, owner.principal, { expiresInDays: 365 })
            })

            it("refuses a session without a sid (minted before sessions were recorded)", async function () {
                const { principal } = await signIn(randomEmail())
                const withoutSid: Principal = { ...principal, sessionId: undefined }
                const refused = await outcome(this, withoutSid, createMutation, { input: { name: "rw" } })
                expect(refused.code).to.equal("FAILED_PRECONDITION")
            })

            it("lets a fresh sign-in create a read-write, long-lived token", async function () {
                const { principal } = await signedInMinutesAgo(1)
                await createToken(this, principal, { expiresInDays: 365 })
            })

            it("refuses read-write or longer than 30 days after 10 minutes, and allows short read-only", async function () {
                const { principal } = await signedInMinutesAgo(11)
                const readWrite = await outcome(this, principal, createMutation, { input: { name: "rw" } })
                expect(readWrite.code).to.equal("FAILED_PRECONDITION")
                const longReadOnly = await outcome(this, principal, createMutation, {
                    input: { name: "ro", readOnly: true, expiresInDays: 31 },
                })
                expect(longReadOnly.code).to.equal("FAILED_PRECONDITION")
                const shortReadOnly = await outcome(this, principal, createMutation, {
                    input: { name: "ro", readOnly: true, expiresInDays: 30 },
                })
                expect(shortReadOnly.code).to.equal("OK")
            })

            it("does not count a refresh as a sign-in", async function () {
                const { principal, session } = await signedInMinutesAgo(11)
                await builtinAuthService.refreshSession(session.refreshToken)
                const readWrite = await outcome(this, principal, createMutation, { input: { name: "rw" } })
                expect(readWrite.code).to.equal("FAILED_PRECONDITION")
            })
        })
    })
})

async function eventsOf(tokenId: string) {
    return await identityDb
        .select()
        .from(accessTokenEventsTable)
        .where(eq(accessTokenEventsTable.tokenId, tokenId))
        .orderBy(asc(accessTokenEventsTable.rowCreatedAt), asc(accessTokenEventsTable.id))
}

async function expectRefused(promise: Promise<unknown>, status: string): Promise<void> {
    try {
        await promise
    } catch (error) {
        expect(error).to.be.instanceOf(RpcError)
        expect((error as RpcError).status).to.equal(status)
        return
    }
    throw new Error(`expected a ${status} refusal`)
}
