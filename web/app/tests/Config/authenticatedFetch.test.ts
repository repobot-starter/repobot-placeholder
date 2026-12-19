import { describe, expect, it, vi } from "vitest"
import { authenticatedFetch, type AuthenticatedFetchDeps } from "@base/core"

// authenticatedFetch is the sanctioned transport for the project's own HTTP
// functions: bearer session, one-shot recovery on 401, body resent on retry.

function makeDeps(overrides: { tokens: Array<string | null>; responses: Response[]; sandbox?: boolean }): {
    deps: AuthenticatedFetchDeps
    fetchMock: ReturnType<typeof vi.fn>
    authClient: Record<string, ReturnType<typeof vi.fn>>
} {
    const tokens = [...overrides.tokens]
    const authClient = {
        getToken: vi.fn(async () => (tokens.length > 1 ? tokens.shift()! : (tokens[0] ?? null))),
        signInAnonymously: vi.fn(async () => undefined),
        signOut: vi.fn(async () => undefined),
    }
    const responses = [...overrides.responses]
    const fetchMock = vi.fn(async () => responses.shift() ?? new Response("", { status: 500 }))
    return {
        deps: {
            authClient: authClient as never,
            recoverSandboxSession: async () => overrides.sandbox === true,
            fetch: fetchMock as never,
        },
        fetchMock,
        authClient,
    }
}

const authorizationOf = (call: unknown[]): string | null => (call[0] as Request).headers.get("Authorization")

describe("authenticatedFetch", () => {
    it("sends the session as a bearer token and returns the response", async () => {
        const { deps, fetchMock } = makeDeps({ tokens: ["good"], responses: [new Response("ok")] })
        const response = await authenticatedFetch(
            "http://x.invalid/fn",
            { method: "POST", body: "{}" },
            {},
            deps,
        )
        expect(await response.text()).toBe("ok")
        expect(authorizationOf(fetchMock.mock.calls[0])).toBe("Bearer good")
    })

    it("throws when signed out unless guests are allowed", async () => {
        const signedOut = makeDeps({ tokens: [null], responses: [] })
        await expect(authenticatedFetch("http://x.invalid/fn", {}, {}, signedOut.deps)).rejects.toThrow(
            /Sign in/,
        )
        const guest = makeDeps({ tokens: [null, "guest"], responses: [new Response("ok")] })
        await authenticatedFetch("http://x.invalid/fn", {}, { guest: true }, guest.deps)
        expect(guest.authClient.signInAnonymously).toHaveBeenCalledTimes(1)
        expect(authorizationOf(guest.fetchMock.mock.calls[0])).toBe("Bearer guest")
    })

    it("on 401 recovers once and resends the same body with the new token", async () => {
        const { deps, fetchMock, authClient } = makeDeps({
            tokens: ["stale", "fresh"],
            responses: [new Response("no", { status: 401 }), new Response("ok")],
            sandbox: true,
        })
        const response = await authenticatedFetch(
            "http://x.invalid/fn",
            { method: "POST", body: '{"a":1}' },
            {},
            deps,
        )
        expect(response.status).toBe(200)
        expect(fetchMock).toHaveBeenCalledTimes(2)
        expect(authorizationOf(fetchMock.mock.calls[1])).toBe("Bearer fresh")
        expect(await (fetchMock.mock.calls[1][0] as Request).text()).toBe('{"a":1}')
        expect(authClient.signOut).not.toHaveBeenCalled()
    })

    it("on 401 without a sandbox session drops the session; a signed-in-only call returns the 401", async () => {
        const { deps, fetchMock, authClient } = makeDeps({
            tokens: ["stale"],
            responses: [new Response("no", { status: 401 })],
        })
        const response = await authenticatedFetch("http://x.invalid/fn", {}, {}, deps)
        expect(response.status).toBe(401)
        expect(fetchMock).toHaveBeenCalledTimes(1)
        expect(authClient.signOut).toHaveBeenCalledTimes(1)
    })

    it("does not retry other failures", async () => {
        const { deps, fetchMock } = makeDeps({
            tokens: ["good"],
            responses: [new Response("boom", { status: 500 })],
        })
        expect((await authenticatedFetch("http://x.invalid/fn", {}, {}, deps)).status).toBe(500)
        expect(fetchMock).toHaveBeenCalledTimes(1)
    })
})
