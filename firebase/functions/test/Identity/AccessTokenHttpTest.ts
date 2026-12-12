import { createServer, Server } from "node:http"
import { AddressInfo } from "node:net"
import { expect } from "chai"
import { buildGraphqlExpressApp } from "../../src/Graphql/GraphqlServer.js"
import { newIdempotencyKey } from "../Utils/Factories/RandomValues.js"
import { asUser, executeGqlAt } from "../Utils/Gql/GqlUtils.js"
import { addDefaults } from "../Utils/TestContext.js"

// The client package (repo root client/) is outside this tsconfig's rootDir,
// so it is loaded at run time; its own build (`npm run client:build`)
// typechecks it. This is the shape the test uses.
interface ClientErrorShape extends Error {
    status: number
    code: string | undefined
}
interface ClientModule {
    ClientError: new (...args: never[]) => ClientErrorShape
    createClient(options: { url: string; token?: string }): {
        request(document: unknown, variables?: unknown): Promise<Record<string, Record<string, string>>>
    }
    CurrentUserDocument: unknown
    UpdateUserDocument: unknown
}
const clientModulePath = new URL("../../../../client/src/index.ts", import.meta.url).href
const { ClientError, createClient, CurrentUserDocument, UpdateUserDocument } = (await import(
    clientModulePath
)) as ClientModule
type ClientError = ClientErrorShape

/**
 * The typed client (client/, docs/clients.md) against the real HTTP endpoint
 * with personal access tokens: what a script, bot or desktop shell does.
 */
describe("Typed client over HTTP with access tokens", function () {
    let server: Server
    let graphqlUrl: string

    beforeEach(function (done) {
        server = createServer(buildGraphqlExpressApp())
        server.listen(0, "127.0.0.1", () => {
            graphqlUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
            done()
        })
    })

    afterEach(function (done) {
        server.close(() => done())
    })

    async function mint(context: Mocha.Context, readOnly: boolean): Promise<string> {
        const created = await executeGqlAt<{ secret: string }>(
            context.apolloServer,
            `mutation($input: CreateAccessTokenInput!) { createAccessToken(input: $input) { secret } }`,
            { input: { name: readOnly ? "dashboard" : "bot", readOnly } },
            "createAccessToken",
            asUser(context.defaults.user!),
        )
        return created.secret
    }

    it("runs typed operations as the token's user", async function () {
        await addDefaults(this, ["account", "user"])
        const client = createClient({ url: graphqlUrl, token: await mint(this, false) })
        const { currentUser } = await client.request(CurrentUserDocument)
        expect(currentUser.id).to.equal(this.defaults.user!.id)
        const { updateUser } = await client.request(UpdateUserDocument, {
            input: {
                objectId: currentUser.id,
                idempotencyKey: newIdempotencyKey(),
                fields: { displayName: "Bot" },
            },
        })
        expect(updateUser.displayName).to.equal("Bot")
    })

    it("records where the token was used from the request's headers", async function () {
        await addDefaults(this, ["account", "user"])
        const secret = await mint(this, true)
        const response = await fetch(graphqlUrl, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                authorization: `Bearer ${secret}`,
                "user-agent": "nightly-export/2.1 (+cron)",
                // A caller-written entry, then the one the front end appended.
                "x-forwarded-for": "198.51.100.66, 203.0.113.7",
            },
            body: JSON.stringify({ query: "query { currentUser { id } }" }),
        })
        expect(response.status).to.equal(200)
        const tokens = await executeGqlAt<{ lastUsedIp: string; lastUsedUserAgent: string }[]>(
            this.apolloServer,
            `query { accessTokens { lastUsedIp lastUsedUserAgent } }`,
            {},
            "accessTokens",
            asUser(this.defaults.user!),
        )
        expect(tokens[0]).to.deep.equal({
            lastUsedIp: "203.0.113.7",
            lastUsedUserAgent: "nightly-export/2.1 (+cron)",
        })
    })

    it("answers 403 to a read-only token's mutation and 401 to a bad token", async function () {
        await addDefaults(this, ["account", "user"])
        const readOnly = createClient({ url: graphqlUrl, token: await mint(this, true) })
        const { currentUser } = await readOnly.request(CurrentUserDocument)
        const refused = await readOnly
            .request(UpdateUserDocument, {
                input: {
                    objectId: currentUser.id,
                    idempotencyKey: newIdempotencyKey(),
                    fields: { displayName: "x" },
                },
            })
            .catch((error: unknown) => error)
        expect(refused).to.be.instanceOf(ClientError)
        expect((refused as ClientError).status).to.equal(403)
        expect((refused as ClientError).code).to.equal("PERMISSION_DENIED")

        const bad = createClient({ url: graphqlUrl, token: "sbat_not-a-token" })
        const unauthenticated = await bad.request(CurrentUserDocument).catch((error: unknown) => error)
        expect((unauthenticated as ClientError).status).to.equal(401)
        expect((unauthenticated as ClientError).code).to.equal("UNAUTHENTICATED")
    })

    it("refuses plain http except to this machine", function () {
        expect(() => createClient({ url: "http://app.example.com/graphql", token: "sbat_x" })).to.throw(
            /https/,
        )
        expect(() => createClient({ url: "http://localhost:5001/x", token: "sbat_x" })).to.not.throw()
        expect(() => createClient({ url: "http://[::1]:5001/x", token: "sbat_x" })).to.not.throw()
        expect(() => createClient({ url: "https://app.example.com/graphql", token: "sbat_x" })).to.not.throw()
    })

    it("lets the token option decide the Authorization header", async function () {
        await addDefaults(this, ["account", "user"])
        const client = (
            createClient as unknown as (options: {
                url: string
                token: string
                headers: Record<string, string>
            }) => ReturnType<typeof createClient>
        )({
            url: graphqlUrl,
            token: await mint(this, false),
            headers: { AUTHORIZATION: "Bearer sbat_wrong" },
        })
        const { currentUser } = await client.request(CurrentUserDocument)
        expect(currentUser.id).to.equal(this.defaults.user!.id)
    })

    it("refuses anything but an access token as its credential", function () {
        expect(() => createClient({ url: graphqlUrl, token: "eyJhbGciOi.session.jwt" })).to.throw(/sbat_/)
    })
})
