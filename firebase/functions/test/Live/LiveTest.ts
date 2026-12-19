import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { expect } from "chai"
import { User } from "../../src/Data/Identity/User.js"
import {
    DISCONNECT_ATTEMPTS,
    FakeLiveRelayWrapper,
    HttpLiveRelayWrapper,
    RecordedLiveRelayCall,
    setLiveRelayWrapperForTests,
} from "../../src/DependencyWrappers/LiveRelayWrapper/index.js"
import { FakeMailWrapper, setMailWrapperForTests } from "../../src/DependencyWrappers/MailWrapper/index.js"
import { GraphqlRequestContext } from "../../src/Graphql/GraphqlServer.js"
import { accountService } from "../../src/Services/Identity/AccountService.js"
import { accessTokenService } from "../../src/Services/Identity/AccessTokenService.js"
import { builtinAuthService } from "../../src/Services/Identity/BuiltinAuth/BuiltinAuthService.js"
import { teamService } from "../../src/Services/Identity/TeamService.js"
import { userService } from "../../src/Services/Identity/UserService.js"
import {
    LIVE_MAX_DATA_BYTES,
    LIVE_TICKET_BURST,
    liveService,
    resetLiveTicketRateForTests,
    setLiveTopicsForTests,
} from "../../src/Services/Live/LiveService.js"
import { liveTopic, LiveTopicRegistry } from "../../src/Services/Live/LiveTopicRules.js"
import { projectService } from "../../src/Services/Project/ProjectService.js"
import { Principal } from "../../src/Utils/Principal.js"
import { RpcError } from "../../src/Utils/RpcError.js"
import {
    buildAddProjectMemberInput,
    buildUpdateProjectMemberInput,
} from "../Utils/Factories/ProjectFactory.js"
import { newIdempotencyKey, randomEmail } from "../Utils/Factories/RandomValues.js"
import { asUser } from "../Utils/Gql/GqlUtils.js"
import { addDefaults, TestContext } from "../Utils/TestContext.js"

const RELAY_URL = "https://live-relay.example.test"
const DEPLOY_SLUG = "desk-dev-a1b2c3"
// Fake keys for tests only, never a real environment's.
const FAKE_PUBLISH_SECRET = Buffer.from("fake-publish-secret").toString("base64url") // gitleaks:allow (public test vector)
const PUBLISH_KEY = ["lp1", Buffer.from(DEPLOY_SLUG).toString("base64url"), FAKE_PUBLISH_SECRET].join(".")
const TICKET_KEY = "fake-ticket-key-for-live-tests" // gitleaks:allow (public test vector)
const ORIGIN = "https://desk.example.test"

/** One topic of every kind, as an app would declare them. */
const registry: LiveTopicRegistry = {
    prices: liveTopic.publicField("The public price board."),
    board: liveTopic.workspaceShared("The app's one shared board."),
    lobby: liveTopic.workspaceShared("The app-wide lobby, guests included.", { guests: true }),
    fills: liveTopic.ownData(),
    orders: liveTopic.accountData(),
    project: liveTopic.memberOnly(
        "projectService.getProjectForActor: the project's members",
        async ({ resourceId, actor }) => {
            await projectService.getProjectForActor(resourceId, actor)
            return true
        },
    ),
    // Checks that answer anything but exactly true refuse.
    lookupUndefined: liveTopic.memberOnly("a lookup that found nothing", async () => undefined),
    lookupNull: liveTopic.memberOnly("a lookup that found nothing", async () => null),
    lookupRow: liveTopic.memberOnly("a lookup that returns a row", async () => ({ id: "row" })),
    ping: liveTopic.stateless(),
    audit: liveTopic.operatorOnly(),
    match: liveTopic.memberOnly("a match's players", async () => true, { guests: true, data: true }),
}

const liveTicketMutation = `mutation Live($input: LiveTicketInput!) {
    liveTicket(input: $input) { url ticket expiresTime topics { key resourceId topic } }
}`

interface TicketAnswer {
    url: string
    ticket: string
    expiresTime: string
    topics: { key: string; resourceId: string | null; topic: string }[]
}

interface Outcome {
    ticket: TicketAnswer | null | undefined
    code: string | undefined
    message: string | undefined
}

interface Claims {
    s: string
    u: string
    t: string[]
    o: string | null
    e: number
    j: string
    g?: boolean
    k?: number
}

/** The relay's check (repobot src/Services/Live/LiveTicket.ts verifyLiveTicket): signature under the ticket key. */
function verifyAsRelay(ticket: string, ticketKey = TICKET_KEY): Claims | undefined {
    const [version, payloadPart, signature] = ticket.split(".")
    if (version !== "v1" || payloadPart === undefined || signature === undefined) return undefined
    const expected = createHmac("sha256", ticketKey)
        .update(`live-ticket.v1.${payloadPart}`)
        .digest("base64url")
    if (expected !== signature) return undefined
    return JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8")) as Claims
}

async function withAccount(principal: Principal): Promise<Principal> {
    if (principal.userId === undefined) return principal
    const user = await userService.getUserByIdOrThrow(principal.userId)
    return { ...principal, accountId: user.accountId }
}

/** liveTicket as a request from `origin` (null: no Origin header) by `principal` (null: no session). */
async function askTicket(
    context: TestContext,
    principal: Principal | null,
    topics: { key: string; resourceId?: string }[],
    origin: string | null = ORIGIN,
): Promise<Outcome> {
    const requestContext = new GraphqlRequestContext(
        principal === null ? undefined : await withAccount(principal),
        {
            origin: origin ?? undefined,
        },
    )
    let response
    try {
        response = await context.apolloServer.executeOperation(
            { query: liveTicketMutation, variables: { input: { topics } } },
            { contextValue: requestContext },
        )
    } catch (error) {
        // The gate refuses the whole request (HTTP 401/403) before any resolver runs.
        assert(error instanceof RpcError, String(error))
        return { ticket: null, code: error.status, message: error.message }
    }
    assert(response.body.kind === "single")
    const result = response.body.singleResult
    const error = result.errors?.[0]
    return {
        ticket: (result.data as { liveTicket?: TicketAnswer | null } | null | undefined)?.liveTicket,
        code: error?.extensions?.code as string | undefined,
        message: error?.message,
    }
}

async function granted(
    context: TestContext,
    principal: Principal | null,
    topics: { key: string; resourceId?: string }[],
    origin?: string | null,
): Promise<{ answer: TicketAnswer; claims: Claims }> {
    const outcome = await askTicket(context, principal, topics, origin)
    expect(outcome.code, outcome.message).to.equal(undefined)
    assert(outcome.ticket != null)
    const claims = verifyAsRelay(outcome.ticket.ticket)
    assert(claims !== undefined, "the relay accepts the ticket's signature")
    return { answer: outcome.ticket, claims }
}

async function refusal(
    context: TestContext,
    principal: Principal | null,
    topics: { key: string; resourceId?: string }[],
    origin?: string | null,
): Promise<string | undefined> {
    const outcome = await askTicket(context, principal, topics, origin)
    expect(outcome.ticket ?? null, "no ticket is issued").to.equal(null)
    return outcome.code
}

/** A person who signed up on their own: OWNER of their own account. */
async function signUp(): Promise<User> {
    const account = await accountService.createAccount({
        idempotencyKey: newIdempotencyKey(),
        fields: { name: "Their account" },
    })
    return await userService.createUser({
        idempotencyKey: newIdempotencyKey(),
        fields: { accountId: account.id, email: randomEmail(), displayName: "Someone" },
    })
}

/** `member` joins `owner`'s account. */
async function join(owner: User, member: User): Promise<void> {
    const link = await teamService.invite({ actingUserId: owner.id, email: member.email })
    const token = new URL(link.acceptUrl, "https://app.example.test").searchParams.get("invitation")!
    await teamService.accept({ actingUserId: member.id, token, leaveCurrentAccount: true })
}

function setLiveEnv(on: boolean): void {
    if (on) {
        process.env.LIVE_URL = RELAY_URL
        process.env.LIVE_PUBLISH_KEY = PUBLISH_KEY
        process.env.LIVE_TICKET_KEY = TICKET_KEY
    } else {
        delete process.env.LIVE_URL
        delete process.env.LIVE_PUBLISH_KEY
        delete process.env.LIVE_TICKET_KEY
    }
}

describe("Live updates", function () {
    let relay: FakeLiveRelayWrapper
    let owner: User
    let stranger: User
    const saved = {
        url: process.env.LIVE_URL,
        publishKey: process.env.LIVE_PUBLISH_KEY,
        ticketKey: process.env.LIVE_TICKET_KEY,
        operators: process.env.OPERATOR_EMAILS,
        shared: process.env.WORKSPACE_SHARED_ACCESS,
    }

    beforeEach(async function () {
        await addDefaults(this, ["account", "user", "project"])
        owner = await userService.getUserByIdOrThrow(this.defaults.user!.id)
        stranger = await signUp()
        relay = new FakeLiveRelayWrapper()
        setLiveRelayWrapperForTests(relay)
        setLiveTopicsForTests(registry)
        setMailWrapperForTests(new FakeMailWrapper())
        setLiveEnv(true)
        resetLiveTicketRateForTests()
    })

    afterEach(function () {
        setLiveRelayWrapperForTests(undefined)
        setLiveTopicsForTests(undefined)
        setMailWrapperForTests(undefined)
        const restore = (name: string, value: string | undefined) => {
            if (value === undefined) delete process.env[name]
            else process.env[name] = value
        }
        restore("LIVE_URL", saved.url)
        restore("LIVE_PUBLISH_KEY", saved.publishKey)
        restore("LIVE_TICKET_KEY", saved.ticketKey)
        restore("OPERATOR_EMAILS", saved.operators)
        restore("WORKSPACE_SHARED_ACCESS", saved.shared)
    })

    const publishes = (): RecordedLiveRelayCall[] => relay.calls.filter((call) => call.kind === "publish")
    const disconnects = (): string[] =>
        relay.calls.flatMap((call) => (call.kind === "disconnectUser" ? [call.userId] : []))

    describe("tickets", function () {
        it("are signed in the relay's format, bound to the page origin, short-lived and single-use ids", async function () {
            const before = Math.floor(Date.now() / 1000)
            const { answer, claims } = await granted(this, asUser(owner), [
                { key: "fills" },
                { key: "board" },
            ])
            expect(claims.s).to.equal(DEPLOY_SLUG)
            expect(claims.u).to.equal(owner.id)
            expect(claims.t).to.deep.equal([`fills:u:${owner.id}`, "board:app"])
            expect(claims.o).to.equal(ORIGIN)
            expect(claims.e).to.be.within(before + 59, before + 61)
            expect(claims.j).to.match(/^[A-Za-z0-9_-]{16,64}$/)
            expect(answer.url).to.equal(`${RELAY_URL}/subscribe?ticket=${encodeURIComponent(answer.ticket)}`)
            expect(answer.topics).to.deep.equal([
                { key: "fills", resourceId: null, topic: `fills:u:${owner.id}` },
                { key: "board", resourceId: null, topic: "board:app" },
            ])
            expect(new Date(answer.expiresTime).getTime()).to.equal(claims.e * 1000)
            // Another key (another environment) cannot have signed it.
            expect(verifyAsRelay(answer.ticket, "another-environments-key")).to.equal(undefined)
            // Each ticket has its own id.
            const again = await granted(this, asUser(owner), [{ key: "fills" }])
            expect(again.claims.j).to.not.equal(claims.j)
        })

        it("are native (origin null) for a request without an Origin header from a caller with a user, guests included (review S8)", async function () {
            const native = await granted(this, asUser(owner), [{ key: "fills" }], null)
            expect(native.claims.o).to.equal(null)
            expect(native.claims.g).to.equal(undefined)
            // A native guest gets a ticket, still flagged as a guest for the relay's guest cap.
            const guest = await granted(this, { ...asUser(owner), isGuest: true }, [{ key: "lobby" }], null)
            expect(guest.claims.o).to.equal(null)
            expect(guest.claims.g).to.equal(true)
            // The topic rules still apply to native guests.
            expect(
                await refusal(this, { ...asUser(owner), isGuest: true }, [{ key: "board" }], null),
            ).to.equal("PERMISSION_DENIED")
            // No session: no ticket.
            expect(await refusal(this, null, [{ key: "prices" }], null)).to.equal("UNAUTHENTICATED")
        })

        it("flag guest sessions (which have a provisioned user id) so the relay counts them as guests", async function () {
            const guest = await granted(this, { ...asUser(owner), isGuest: true }, [{ key: "lobby" }])
            expect(guest.claims.u).to.equal(owner.id)
            expect(guest.claims.g).to.equal(true)
            // A signed-in user's ticket carries no flag (the payload older relays know).
            const member = await granted(this, asUser(owner), [{ key: "lobby" }])
            expect(Object.keys(member.claims)).to.deep.equal(["s", "u", "t", "o", "e", "j"])
        })

        it("name the environment's key epoch when its keys were rotated (lp2 publish key)", async function () {
            process.env.LIVE_PUBLISH_KEY = [
                "lp2",
                Buffer.from(DEPLOY_SLUG).toString("base64url"),
                "3",
                FAKE_PUBLISH_SECRET,
            ].join(".")
            expect(liveService.isEnabled()).to.equal(true)
            const { claims } = await granted(this, asUser(owner), [{ key: "fills" }])
            expect([claims.s, claims.k]).to.deep.equal([DEPLOY_SLUG, 3])
            for (const broken of ["0", "01", "x", ""]) {
                process.env.LIVE_PUBLISH_KEY = [
                    "lp2",
                    Buffer.from(DEPLOY_SLUG).toString("base64url"),
                    broken,
                    FAKE_PUBLISH_SECRET,
                ].join(".")
                expect(liveService.isEnabled(), broken).to.equal(false)
            }
        })

        it(`are limited per user to a burst of ${LIVE_TICKET_BURST}, then 30 a minute (F3)`, async function () {
            for (let index = 0; index < LIVE_TICKET_BURST; index++) {
                await granted(this, asUser(owner), [{ key: "fills" }])
            }
            expect(await refusal(this, asUser(owner), [{ key: "fills" }])).to.equal("RESOURCE_EXHAUSTED")
            // Another user has their own budget.
            await granted(this, asUser(stranger), [{ key: "fills" }])
            // Off (no LIVE_* values): no budget is spent or checked.
            setLiveEnv(false)
            expect((await askTicket(this, asUser(owner), [{ key: "fills" }])).code).to.equal(undefined)
        })

        it("take the page origin from the request's headers, as GraphqlServer passes them", async function () {
            const response = await this.apolloServer.executeOperation(
                { query: liveTicketMutation, variables: { input: { topics: [{ key: "fills" }] } } },
                {
                    contextValue: new GraphqlRequestContext(await withAccount(asUser(owner)), {
                        headers: { origin: ORIGIN },
                    }),
                },
            )
            assert(response.body.kind === "single")
            const answer = (response.body.singleResult.data as { liveTicket: TicketAnswer }).liveTicket
            expect(verifyAsRelay(answer.ticket)?.o).to.equal(ORIGIN)
        })

        it("the GraphQL context keeps allow-listed request headers only, never credentials", function () {
            const context = new GraphqlRequestContext(undefined, {
                headers: {
                    origin: ORIGIN,
                    "user-agent": "Desk/1.0",
                    "accept-language": "en-GB",
                    "x-forwarded-for": "203.0.113.7",
                    authorization: "Bearer secret-token",
                    cookie: "session=secret",
                    "proxy-authorization": "Basic c2VjcmV0",
                    "x-spaceboy-client-ip": "198.51.100.1",
                    "x-spaceboy-client-ip-signature": "signature",
                    "x-custom": "anything",
                },
            })
            expect(context.requestOrigin).to.equal(ORIGIN)
            expect(context.request?.headers).to.deep.equal({
                origin: ORIGIN,
                "user-agent": "Desk/1.0",
                "accept-language": "en-GB",
                "x-forwarded-for": "203.0.113.7",
            })
        })

        it("are refused once the caller's sign-in session has ended, and to a token without a session (F1)", async function () {
            const saved = { jwt: process.env.AUTH_JWT_SECRET, mode: process.env.AUTH_MODE }
            process.env.AUTH_JWT_SECRET = "bb".repeat(32)
            try {
                const mail = new FakeMailWrapper()
                setMailWrapperForTests(mail)
                const email = randomEmail()
                await builtinAuthService.sendSignInCode(email, "https://app.example.test")
                const code = mail.lastMessageTo(email)!.html.match(/>(\d{6})</)![1]!
                const result = await builtinAuthService.verifyEmailCode({
                    email,
                    code,
                    purposes: ["SIGN_IN", "SIGN_UP"],
                })
                assert(result.kind === "session")
                const user = (await userService.getUserByEmail(email))!
                // What PrincipalService builds from the session's JWT: its `sid`
                // is the refresh-token family, the refresh token's prefix.
                const sessionId = result.session.refreshToken.split(".")[0]!
                const principal: Principal = { ...asUser(user), authSubject: user.authSubject!, sessionId }
                // Deployed apps run built-in auth; only there do sessions end.
                process.env.AUTH_MODE = "builtin"

                // A live session gets its ticket.
                const live = await granted(this, principal, [{ key: "fills" }])
                expect(live.claims.u).to.equal(user.id)
                // A token without a session id (older than sessions) does not.
                const withoutSid: Principal = { ...asUser(user), authSubject: user.authSubject! }
                expect(await refusal(this, withoutSid, [{ key: "fills" }])).to.equal("UNAUTHENTICATED")
                // Nor does another identity's session id.
                expect(await refusal(this, { ...asUser(owner), sessionId }, [{ key: "fills" }])).to.equal(
                    "UNAUTHENTICATED",
                )
                // Signed out: the same (still unexpired) access token is refused,
                // with the error the web client treats as "sign in again".
                await builtinAuthService.signOut(result.session.refreshToken)
                const outcome = await askTicket(this, principal, [{ key: "fills" }])
                expect(outcome.ticket ?? null).to.equal(null)
                expect(outcome.code).to.equal("UNAUTHENTICATED")
                expect(outcome.message).to.match(/Sign in again/)
            } finally {
                if (saved.jwt === undefined) delete process.env.AUTH_JWT_SECRET
                else process.env.AUTH_JWT_SECRET = saved.jwt
                if (saved.mode === undefined) delete process.env.AUTH_MODE
                else process.env.AUTH_MODE = saved.mode
            }
        })

        it("never take a wildcard or malformed origin", async function () {
            for (const origin of [
                "*",
                "null",
                "https://desk.example.test/",
                "https://desk.example.test/path",
                "ftp://x.test",
            ]) {
                expect(await refusal(this, asUser(owner), [{ key: "fills" }], origin), origin).to.equal(
                    "INVALID_ARGUMENT",
                )
            }
        })

        it("refuse undeclared topics, malformed keys and more than 20 topics", async function () {
            expect(await refusal(this, asUser(owner), [{ key: "secrets" }])).to.equal("PERMISSION_DENIED")
            expect(await refusal(this, asUser(owner), [{ key: "fills:u:someone" }])).to.equal(
                "INVALID_ARGUMENT",
            )
            expect(await refusal(this, asUser(owner), [{ key: "constructor" }])).to.equal("PERMISSION_DENIED")
            const many = Array.from({ length: 21 }, () => ({ key: "board" }))
            expect(await refusal(this, asUser(owner), many)).to.equal("INVALID_ARGUMENT")
            expect(await refusal(this, asUser(owner), [])).to.equal("INVALID_ARGUMENT")
        })

        it("leave a refused topic out and grant the rest, and refuse only when every topic is refused (review S1)", async function () {
            const projectId = this.defaults.project!.id
            const { answer, claims } = await granted(this, asUser(stranger), [
                { key: "board" },
                { key: "audit" },
                { key: "secrets" },
                { key: "project", resourceId: projectId },
                { key: "fills", resourceId: owner.id },
            ])
            expect(claims.t).to.deep.equal(["board:app"])
            expect(answer.topics.map((topic) => topic.key)).to.deep.equal(["board"])
            // A guest keeps the topics open to guests.
            const guest = await granted(this, { ...asUser(stranger), isGuest: true }, [
                { key: "board" },
                { key: "lobby" },
            ])
            expect(guest.claims.t).to.deep.equal(["lobby:app"])
            expect(await refusal(this, asUser(stranger), [{ key: "audit" }, { key: "secrets" }])).to.equal(
                "PERMISSION_DENIED",
            )
            // An ended session still refuses the whole request.
            expect(await refusal(this, null, [{ key: "prices" }, { key: "fills" }])).to.equal(
                "UNAUTHENTICATED",
            )
        })
    })

    describe("the seven rules", function () {
        it("publicField: any session, guests included", async function () {
            const { claims } = await granted(this, { ...asUser(stranger), isGuest: true }, [
                { key: "prices" },
            ])
            expect(claims.t).to.deep.equal(["prices:app"])
            await granted(this, asUser(owner), [{ key: "prices" }])
            // The gate wants a session (a guest one suffices) before any rule runs.
            expect(await refusal(this, null, [{ key: "prices" }])).to.equal("UNAUTHENTICATED")
        })

        it("workspaceShared: signed-in callers; guests only when declared; operators only when the app says so", async function () {
            expect(await refusal(this, null, [{ key: "board" }])).to.equal("UNAUTHENTICATED")
            await granted(this, asUser(stranger), [{ key: "board" }])
            const guest = { ...asUser(stranger), isGuest: true }
            expect(await refusal(this, guest, [{ key: "board" }])).to.equal("PERMISSION_DENIED")
            await granted(this, guest, [{ key: "lobby" }])

            process.env.WORKSPACE_SHARED_ACCESS = "operators"
            process.env.OPERATOR_EMAILS = owner.email
            expect(await refusal(this, asUser(stranger), [{ key: "board" }])).to.equal("PERMISSION_DENIED")
            await granted(this, asUser(owner), [{ key: "board" }])
        })

        it("ownData: the topic is always the caller's own; no id can be asked for", async function () {
            const mine = await granted(this, asUser(owner), [{ key: "fills" }])
            const theirs = await granted(this, asUser(stranger), [{ key: "fills" }])
            expect(mine.claims.t).to.deep.equal([`fills:u:${owner.id}`])
            expect(theirs.claims.t).to.deep.equal([`fills:u:${stranger.id}`])
            expect(await refusal(this, asUser(stranger), [{ key: "fills", resourceId: owner.id }])).to.equal(
                "INVALID_ARGUMENT",
            )
            expect(await refusal(this, null, [{ key: "fills" }])).to.equal("UNAUTHENTICATED")
        })

        it("accountData: the caller's own account, shared by its people", async function () {
            const lead = await signUp()
            const teammate = await signUp()
            await join(lead, teammate)
            const leadTicket = await granted(this, asUser(lead), [{ key: "orders" }])
            const teammateTicket = await granted(this, asUser(teammate), [{ key: "orders" }])
            const strangerTicket = await granted(this, asUser(stranger), [{ key: "orders" }])
            expect(teammateTicket.claims.t).to.deep.equal(leadTicket.claims.t)
            expect(leadTicket.claims.t[0]).to.equal(`orders:a:${lead.accountId}`)
            expect(strangerTicket.claims.t).to.not.deep.equal(leadTicket.claims.t)
            expect(
                await refusal(this, asUser(stranger), [{ key: "orders", resourceId: lead.accountId }]),
            ).to.equal("INVALID_ARGUMENT")
        })

        it("memberOnly: the named check decides, per resource", async function () {
            const projectId = this.defaults.project!.id
            const { claims } = await granted(this, asUser(owner), [{ key: "project", resourceId: projectId }])
            expect(claims.t).to.deep.equal([`project:r:${projectId}`])
            expect(
                await refusal(this, asUser(stranger), [{ key: "project", resourceId: projectId }]),
            ).to.equal("PERMISSION_DENIED")
            // An id that does not exist answers the same as one you may not see.
            expect(
                await refusal(this, asUser(stranger), [{ key: "project", resourceId: "proj_missing" }]),
            ).to.equal("PERMISSION_DENIED")
            expect(await refusal(this, asUser(owner), [{ key: "project" }])).to.equal("INVALID_ARGUMENT")
            // Ids cannot carry the separator, so one name never means two things.
            expect(
                await refusal(this, asUser(owner), [{ key: "project", resourceId: `${projectId}:x` }]),
            ).to.equal("INVALID_ARGUMENT")
        })

        it("memberOnly: a check admits only by returning exactly true", async function () {
            for (const key of ["lookupUndefined", "lookupNull", "lookupRow"]) {
                expect(await refusal(this, asUser(owner), [{ key, resourceId: "anything" }]), key).to.equal(
                    "PERMISSION_DENIED",
                )
            }
        })

        it("stateless: signed-in callers", async function () {
            await granted(this, asUser(stranger), [{ key: "ping" }])
            expect(await refusal(this, null, [{ key: "ping" }])).to.equal("UNAUTHENTICATED")
        })

        it("operatorOnly: the app's operators", async function () {
            process.env.OPERATOR_EMAILS = ""
            expect(await refusal(this, asUser(owner), [{ key: "audit" }])).to.equal("PERMISSION_DENIED")
            process.env.OPERATOR_EMAILS = owner.email
            await granted(this, asUser(owner), [{ key: "audit" }])
            expect(await refusal(this, asUser(stranger), [{ key: "audit" }])).to.equal("PERMISSION_DENIED")
        })
    })

    describe("publishing", function () {
        const caller = (user: User) => ({ principal: asUser(user) })

        it("publish sends 'changed' to the topic built on the server", async function () {
            await liveService.publish({ key: "orders", accountId: owner.accountId })
            await liveService.publish({ key: "board" })
            expect(publishes()).to.deep.equal([
                { kind: "publish", publishKey: PUBLISH_KEY, topic: `orders:a:${owner.accountId}` },
                { kind: "publish", publishKey: PUBLISH_KEY, topic: "board:app" },
            ])
        })

        it("publish refuses undeclared keys and ids the rule does not take", async function () {
            await expect(liveService.publish({ key: "secrets" })).to.be.rejectedWith(
                "not a declared live topic",
            )
            await expect(liveService.publish({ key: "orders", userId: owner.id })).to.be.rejectedWith(
                "accountData",
            )
            await expect(liveService.publish({ key: "orders" })).to.be.rejectedWith("account id")
            expect(publishes()).to.deep.equal([])
        })

        it("publishData sends data on publicField topics and memberOnly topics declared { data: true }", async function () {
            await liveService.publishData({ key: "prices" }, { tick: 1 })
            await liveService.publishData({ key: "match", resourceId: "m1" }, { tick: 2, bots: [{ x: 1 }] })
            expect(publishes()).to.deep.equal([
                { kind: "publish", publishKey: PUBLISH_KEY, topic: "prices:app", data: { tick: 1 } },
                {
                    kind: "publish",
                    publishKey: PUBLISH_KEY,
                    topic: "match:r:m1",
                    data: { tick: 2, bots: [{ x: 1 }] },
                },
            ])
        })

        it("publishData refuses every other topic, and sends data over the cap as 'changed'", async function () {
            for (const ref of [
                { key: "board" },
                { key: "fills", userId: owner.id },
                { key: "orders", accountId: owner.accountId },
                { key: "project", resourceId: "p1" },
                { key: "ping" },
                { key: "audit" },
            ]) {
                await expect(liveService.publishData(ref, { x: 1 })).to.be.rejectedWith("publishData needs")
            }
            await expect(liveService.publishData({ key: "match" }, { x: 1 })).to.be.rejectedWith(
                "resource id",
            )
            expect(publishes()).to.deep.equal([])
            await liveService.publishData({ key: "prices" }, { blob: "x".repeat(LIVE_MAX_DATA_BYTES) })
            expect(publishes()).to.deep.equal([
                { kind: "publish", publishKey: PUBLISH_KEY, topic: "prices:app" },
            ])
            // A bigint or a cycle never throws into the caller's loop: "changed" instead.
            const cyclic: Record<string, unknown> = {}
            cyclic.self = cyclic
            await liveService.publishData({ key: "prices" }, { seq: 1n })
            await liveService.publishData({ key: "prices" }, cyclic)
            expect(publishes().slice(1)).to.deep.equal([
                { kind: "publish", publishKey: PUBLISH_KEY, topic: "prices:app" },
                { kind: "publish", publishKey: PUBLISH_KEY, topic: "prices:app" },
            ])
        })

        it("never sends rows on team, member, signal or operator topics", async function () {
            const appWideQuery = "query { shopProducts { key name } }"
            await liveService.publishQuery(
                caller(owner),
                { key: "orders", accountId: owner.accountId },
                appWideQuery,
            )
            await liveService.publishQuery(
                caller(owner),
                { key: "project", resourceId: this.defaults.project!.id },
                appWideQuery,
            )
            await liveService.publishQuery(caller(owner), { key: "ping" }, appWideQuery)
            await liveService.publishQuery(caller(owner), { key: "audit" }, appWideQuery)
            expect(publishes().map((call) => "data" in call)).to.deep.equal([false, false, false, false])
        })

        it("sends rows on an app-wide topic only when every root field is app-wide", async function () {
            await liveService.publishQuery(
                caller(owner),
                { key: "board" },
                "query { shopProducts { key name } }",
            )
            await liveService.publishQuery(
                caller(owner),
                { key: "board" },
                "query { currentUser { id email } }",
            )
            await liveService.publishQuery(
                caller(owner),
                { key: "board" },
                "query { shopProducts { key } currentUser { id email } }",
            )
            await liveService.publishQuery(
                caller(owner),
                { key: "board" },
                "query { ...Mine } fragment Mine on Query { currentUser { id email } }",
            )
            // A publicField topic takes publicField fields only (not workspaceShared ones).
            await liveService.publishQuery(
                caller(owner),
                { key: "prices" },
                "query { quickBooksStatus { __typename } }",
            )
            await liveService.publishQuery(caller(owner), { key: "prices" }, "query { shopProducts { key } }")
            // Mutations never run.
            await liveService.publishQuery(
                caller(owner),
                { key: "board" },
                "mutation { leaveAccount { id } }",
            )
            const sent = publishes()
            expect(sent.map((call) => "data" in call)).to.deep.equal([
                true,
                false,
                false,
                false,
                false,
                true,
                false,
            ])
            const first = sent[0] as { data: { shopProducts: unknown[] } }
            expect(first.data.shopProducts).to.be.an("array")
            expect(JSON.stringify(sent)).to.not.contain(owner.email)
        })

        it("builds app-wide rows as no one in particular, never as the publisher (review B1)", async function () {
            // 1. A workspaceShared field whose answer depends on the caller:
            // the publisher (the practice's advisor) can read their client
            // list, but followers must never receive it.
            const advisor = caller(owner)
            // The practice's first caller becomes its advisor.
            await this.apolloServer.executeOperation(
                { query: "query { cfoMyMembership { __typename } }" },
                { contextValue: new GraphqlRequestContext(await withAccount(asUser(owner))) },
            )
            const asAdvisor = await this.apolloServer.executeOperation(
                { query: "query { cfoClients { __typename } }" },
                { contextValue: new GraphqlRequestContext(await withAccount(asUser(owner))) },
            )
            assert(asAdvisor.body.kind === "single")
            expect(
                asAdvisor.body.singleResult.errors,
                JSON.stringify(asAdvisor.body.singleResult.errors),
            ).to.equal(undefined)
            await liveService.publishQuery(advisor, { key: "board" }, "query { cfoClients { __typename } }")
            // 2. A guest topic runs as a guest: fields closed to guests (and
            // caller-dependent ones) never ride along; guest-open ones do.
            await liveService.publishQuery(
                advisor,
                { key: "lobby" },
                "query { cfoMyMembership { __typename } }",
            )
            await liveService.publishQuery(advisor, { key: "lobby" }, "query { entryFields { __typename } }")
            await liveService.publishQuery(advisor, { key: "board" }, "query { entryFields { __typename } }")
            // 3. A public field whose argument is the access check
            // (checkoutSession(id): the id is the capability): arguments and
            // variables never produce app-wide rows.
            await liveService.publishQuery(
                advisor,
                { key: "prices" },
                'query { checkoutSession(id: "csn_secret") { __typename } }',
            )
            await liveService.publishQuery(
                advisor,
                { key: "prices" },
                "query Q($id: Id!) { checkoutSession(id: $id) { __typename } }",
                { id: "csn_secret" },
            )
            await liveService.publishQuery(
                advisor,
                { key: "prices" },
                'query { shopProduct(key: "x") { key } }',
            )
            expect(publishes().map((call) => "data" in call)).to.deep.equal([
                false,
                false,
                true,
                true,
                false,
                false,
                false,
            ])
        })

        it("never sends operator-only fields as a user's own rows (review S4)", async function () {
            process.env.OPERATOR_EMAILS = owner.email
            await liveService.publishQuery(
                caller(owner),
                { key: "fills", userId: owner.id },
                "query { currentUser { id } users(input: { connection: { pagination: { first: 1 } } }) { nodes { id } } }",
            )
            await liveService.publishQuery(
                caller(owner),
                { key: "fills", userId: owner.id },
                "query { currentUser { id } }",
            )
            expect(publishes().map((call) => "data" in call)).to.deep.equal([false, true])
        })

        it("moves operator topics to a new name when the operators or the access mode change (review S5)", async function () {
            process.env.OPERATOR_EMAILS = owner.email
            const operatorTicket = await granted(this, asUser(owner), [{ key: "audit" }])
            await liveService.publish({ key: "audit" })
            expect(publishes()[0]).to.deep.include({ topic: operatorTicket.claims.t[0] })
            process.env.OPERATOR_EMAILS = stranger.email
            await liveService.publish({ key: "audit" })
            expect(publishes()[1]).to.not.deep.include({ topic: operatorTicket.claims.t[0] })

            delete process.env.WORKSPACE_SHARED_ACCESS
            const boardTicket = await granted(this, asUser(owner), [{ key: "board" }])
            expect(boardTicket.claims.t).to.deep.equal(["board:app"])
            process.env.WORKSPACE_SHARED_ACCESS = "operators"
            await liveService.publish({ key: "board" })
            expect(publishes()[2]).to.not.deep.include({ topic: "board:app" })
        })

        it("sends a user's own rows only when that user is the caller", async function () {
            const query = "query { currentUser { id email } }"
            await liveService.publishQuery(caller(owner), { key: "fills", userId: owner.id }, query)
            await liveService.publishQuery(caller(owner), { key: "fills", userId: stranger.id }, query)
            await liveService.publishQuery(
                { principal: undefined },
                { key: "fills", userId: stranger.id },
                query,
            )
            const sent = publishes()
            expect(sent.map((call) => "data" in call)).to.deep.equal([true, false, false])
            expect(sent[0]).to.deep.include({ topic: `fills:u:${owner.id}` })
            expect(JSON.stringify(sent[0])).to.contain(owner.email)
            // The stranger's topic got a bare "changed": the owner's rows never reach it.
            expect(JSON.stringify(sent.slice(1))).to.not.contain(owner.email)
        })
    })

    describe("closing streams when access changes", function () {
        it("on team changes: joining, removal, role changes and leaving", async function () {
            const lead = await signUp()
            const teammate = await signUp()
            await join(lead, teammate)
            expect(disconnects()).to.deep.equal([teammate.id])
            await teamService.setMemberRole({ actingUserId: lead.id, userId: teammate.id, role: "OWNER" })
            await teamService.setMemberRole({ actingUserId: lead.id, userId: teammate.id, role: "MEMBER" })
            await teamService.removeMember({ actingUserId: lead.id, userId: teammate.id })
            const another = await signUp()
            await join(lead, another)
            await teamService.leave({ actingUserId: another.id })
            expect(disconnects()).to.deep.equal([
                teammate.id,
                teammate.id,
                teammate.id,
                teammate.id,
                another.id,
                another.id,
            ])
        })

        it("on project membership changes", async function () {
            const member = await signUp()
            const membership = await this.projectHelper.addProjectMember(
                buildAddProjectMemberInput({
                    projectId: this.defaults.project!.id,
                    userId: member.id,
                    role: "EDITOR",
                }),
            )
            await this.projectHelper.updateProjectMember(
                buildUpdateProjectMemberInput({ objectId: membership.id, fields: { role: "VIEWER" } }),
                this.defaults.user!,
            )
            await this.projectHelper.removeProjectMember({ objectId: membership.id }, this.defaults.user!)
            expect(disconnects()).to.deep.equal([member.id, member.id])
        })

        it("when a personal access token is revoked (review S1)", async function () {
            const created = await this.apolloServer.executeOperation(
                {
                    query: "mutation C($input: CreateAccessTokenInput!) { createAccessToken(input: $input) { accessToken { id } } }",
                    variables: { input: { name: "agent" } },
                },
                { contextValue: new GraphqlRequestContext(await withAccount(asUser(owner))) },
            )
            assert(created.body.kind === "single")
            const tokenId = (
                created.body.singleResult.data as { createAccessToken: { accessToken: { id: string } } }
            ).createAccessToken.accessToken.id
            await accessTokenService.revokeAccessToken({ principal: asUser(owner), tokenId })
            expect(disconnects()).to.deep.equal([owner.id])
        })

        it("on sign-out and when sessions are revoked", async function () {
            const savedJwtSecret = process.env.AUTH_JWT_SECRET
            process.env.AUTH_JWT_SECRET = "bb".repeat(32)
            const mail = new FakeMailWrapper()
            setMailWrapperForTests(mail)
            const email = randomEmail()
            await builtinAuthService.sendSignInCode(email, "https://app.example.test")
            const code = mail.lastMessageTo(email)!.html.match(/>(\d{6})</)![1]!
            const result = await builtinAuthService.verifyEmailCode({
                email,
                code,
                purposes: ["SIGN_IN", "SIGN_UP"],
            })
            assert(result.kind === "session")
            const user = (await userService.getUserByEmail(email))!
            await builtinAuthService.signOut(result.session.refreshToken)
            expect(disconnects()).to.deep.equal([user.id])
            await builtinAuthService.revokeAllSessions(user.authSubject!)
            expect(disconnects()).to.deep.equal([user.id, user.id])
            if (savedJwtSecret === undefined) delete process.env.AUTH_JWT_SECRET
            else process.env.AUTH_JWT_SECRET = savedJwtSecret
        })
    })

    describe("the relay client (HttpLiveRelayWrapper)", function () {
        const target = { url: RELAY_URL, publishKey: PUBLISH_KEY }
        let realFetch: typeof fetch
        let answers: (() => Response)[]
        let calls: string[]
        let logged: { level: string; text: string }[]
        let waits: number[]
        let realWarn: typeof console.warn
        let realError: typeof console.error

        beforeEach(function () {
            realFetch = globalThis.fetch
            realWarn = console.warn
            realError = console.error
            calls = []
            logged = []
            waits = []
            globalThis.fetch = (async (url: string | URL) => {
                calls.push(String(url))
                const next = answers.shift()
                if (next === undefined) throw new Error("no answer scripted")
                return next()
            }) as typeof fetch
            console.warn = (text: string) => logged.push({ level: "warn", text })
            console.error = (text: string) => logged.push({ level: "error", text })
        })

        afterEach(function () {
            globalThis.fetch = realFetch
            console.warn = realWarn
            console.error = realError
        })

        const wrapper = (): HttpLiveRelayWrapper =>
            new HttpLiveRelayWrapper(undefined, undefined, async (ms) => {
                waits.push(ms)
            })
        const refused = (status: number, code: string, retryAfter?: string) => (): Response =>
            new Response(JSON.stringify({ error: { http_code: status, code, message: "no" } }), {
                status,
                headers: retryAfter === undefined ? {} : { "retry-after": retryAfter },
            })
        const ok = (): Response => new Response(JSON.stringify({ closed: 1 }), { status: 200 })
        const unreachable = (): Response => {
            throw new TypeError("fetch failed")
        }

        it("retries a refused or failed disconnect with backoff, and logs a final failure as an error", async function () {
            answers = [refused(429, "publish_rate_limited", "1"), ok]
            await wrapper().disconnectUser(target, "usr_1")
            expect(calls).to.deep.equal([`${RELAY_URL}/control`, `${RELAY_URL}/control`])
            expect(waits).to.deep.equal([1000])
            expect(logged).to.deep.equal([])

            // A relay deploy: the draining revision answers 503 relay_draining
            // (Retry-After 2) until the retry reaches the new revision.
            calls = []
            waits = []
            answers = [refused(503, "relay_draining", "2"), refused(503, "relay_draining", "2"), ok]
            await wrapper().disconnectUser(target, "usr_1")
            expect(calls).to.have.length(3)
            expect(waits).to.deep.equal([2000, 2000])
            expect(logged).to.deep.equal([])

            calls = []
            waits = []
            answers = [refused(503, "relay_draining", "30"), unreachable, unreachable, unreachable]
            await wrapper().disconnectUser(target, "usr_1")
            expect(calls).to.have.length(DISCONNECT_ATTEMPTS)
            // Retry-After is capped at 2 s; without one the backoff doubles from 250 ms.
            expect(waits[0]).to.equal(2000)
            expect(waits[1]).to.be.within(500, 750)
            expect(waits[2]).to.be.within(1000, 1250)
            expect(logged).to.have.length(1)
            expect(logged[0]!.level).to.equal("error")
            expect(logged[0]!.text).to.contain(
                `disconnect failed after ${DISCONNECT_ATTEMPTS} attempts: relay refused: HTTP 503 relay_draining; relay unreachable: fetch failed`,
            )

            // Unreachable without a Retry-After: a short jittered backoff.
            calls = []
            waits = []
            answers = [unreachable, ok]
            await wrapper().disconnectUser(target, "usr_1")
            expect(calls).to.have.length(2)
            expect(waits[0]).to.be.within(250, 500)
            expect(logged[0]!.text).to.not.contain(PUBLISH_KEY)
        })

        it("never makes the caller wait for the relay: the disconnect runs in the background", async function () {
            let answer: (response: Response) => void = () => undefined
            const pending = new Promise<Response>((resolve) => {
                answer = resolve
            })
            globalThis.fetch = (async (url: string | URL) => {
                calls.push(String(url))
                return pending
            }) as typeof fetch
            setLiveRelayWrapperForTests(wrapper())
            await liveService.disconnectUser("usr_bg")
            // Returned while the relay has not answered.
            expect(calls).to.deep.equal([`${RELAY_URL}/control`])
            answer(ok())
            await new Promise((resolve) => setImmediate(resolve))
            expect(logged).to.deep.equal([])
        })

        it("does not retry a disconnect the relay refused for good (a bad or retired key), but logs it as an error", async function () {
            answers = [refused(401, "key_retired")]
            await wrapper().disconnectUser(target, "usr_1")
            expect(calls).to.have.length(1)
            expect(logged).to.deep.equal([
                {
                    level: "error",
                    text: "[Live] disconnect failed: relay refused: HTTP 401 key_retired; not retried",
                },
            ])
        })

        it("keeps publishes best effort: one attempt, a warning", async function () {
            // A limit refusal is logged as a throttled error instead (HttpLiveRelayWrapperTest).
            answers = [refused(503, "relay_draining", "1")]
            await wrapper().publish(target, { topic: "board:app" })
            expect(calls).to.deep.equal([`${RELAY_URL}/publish`])
            expect(logged).to.deep.equal([
                {
                    level: "warn",
                    text: "[Live] publish board:app failed: relay refused: HTTP 503 relay_draining",
                },
            ])
        })
    })

    describe("off unless the platform staged LIVE_URL and both keys", function () {
        it("answers null, publishes nothing and closes nothing", async function () {
            setLiveEnv(false)
            expect(liveService.isEnabled()).to.equal(false)
            const outcome = await askTicket(this, asUser(owner), [{ key: "fills" }])
            expect(outcome.code).to.equal(undefined)
            expect(outcome.ticket).to.equal(null)
            await liveService.publish({ key: "board" })
            await liveService.publishQuery(
                { principal: asUser(owner) },
                { key: "board" },
                "query { shopProducts { key } }",
            )
            await liveService.disconnectUser(owner.id)
            const lead = await signUp()
            const teammate = await signUp()
            await join(lead, teammate)
            await teamService.removeMember({ actingUserId: lead.id, userId: teammate.id })
            expect(relay.calls).to.deep.equal([])
        })

        it("still reports the same mistakes a deploy would", async function () {
            setLiveEnv(false)
            expect(await refusal(this, asUser(owner), [{ key: "secrets" }])).to.equal("PERMISSION_DENIED")
            expect(await refusal(this, asUser(stranger), [{ key: "audit" }])).to.equal("PERMISSION_DENIED")
            await expect(liveService.publish({ key: "secrets" })).to.be.rejectedWith(
                "not a declared live topic",
            )
        })

        it("treats a partial or malformed configuration as off", async function () {
            for (const broken of [
                { LIVE_URL: "" },
                { LIVE_TICKET_KEY: "" },
                { LIVE_PUBLISH_KEY: "not-a-key" },
                { LIVE_PUBLISH_KEY: `lp1.${Buffer.from("Bad Slug!").toString("base64url")}.c2VjcmV0` },
                { LIVE_URL: "http://relay.example.test" },
            ]) {
                setLiveEnv(true)
                Object.assign(process.env, broken)
                expect(liveService.isEnabled(), JSON.stringify(broken)).to.equal(false)
                expect((await askTicket(this, asUser(owner), [{ key: "fills" }])).ticket).to.equal(null)
            }
            expect(relay.calls).to.deep.equal([])
        })
    })
})
