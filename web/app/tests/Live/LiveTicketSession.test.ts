import { isUnauthenticatedError, liveTicketWithSessionRetry, type LiveTicket } from "@base/core"
import { describe, expect, it, vi } from "vitest"

const ticket: LiveTicket = { url: "https://relay.example.test/subscribe?ticket=t", topics: [] }
const refused = Object.assign(new Error("This sign-in has ended. Sign in again to get live updates."), {
    graphQLErrors: [{ message: "ended", extensions: { code: "UNAUTHENTICATED" } }],
})
const topics = [{ key: "fills" }]

describe("liveTicket and an ended session", () => {
    it("recognises UNAUTHENTICATED only", () => {
        expect(isUnauthenticatedError(refused)).toBe(true)
        expect(isUnauthenticatedError({ errors: [{ extensions: { code: "UNAUTHENTICATED" } }] })).toBe(true)
        expect(isUnauthenticatedError(new Error("network"))).toBe(false)
        expect(
            isUnauthenticatedError({ graphQLErrors: [{ extensions: { code: "PERMISSION_DENIED" } }] }),
        ).toBe(false)
    })

    it("refreshes the session once and retries before giving up (a stale token)", async () => {
        const request = vi.fn().mockRejectedValueOnce(refused).mockResolvedValueOnce(ticket)
        const refreshSession = vi.fn().mockResolvedValue("fresh-token")
        const signOut = vi.fn().mockResolvedValue(undefined)
        const fetchTicket = liveTicketWithSessionRetry({ request, refreshSession, signOut })
        await expect(fetchTicket(topics)).resolves.toBe(ticket)
        expect(refreshSession).toHaveBeenCalledTimes(1)
        expect(request).toHaveBeenCalledTimes(2)
        expect(signOut).not.toHaveBeenCalled()
    })

    it("signs out when the refresh fails (the session was signed out or revoked)", async () => {
        const request = vi.fn().mockRejectedValue(refused)
        const refreshSession = vi.fn().mockResolvedValue(null)
        const signOut = vi.fn().mockResolvedValue(undefined)
        const fetchTicket = liveTicketWithSessionRetry({ request, refreshSession, signOut })
        await expect(fetchTicket(topics)).rejects.toBe(refused)
        expect(request).toHaveBeenCalledTimes(1)
        expect(signOut).toHaveBeenCalledTimes(1)
    })

    it("signs out when the retry is refused too, and never retries twice", async () => {
        const request = vi.fn().mockRejectedValue(refused)
        const refreshSession = vi.fn().mockResolvedValue("fresh-token")
        const signOut = vi.fn().mockResolvedValue(undefined)
        await expect(liveTicketWithSessionRetry({ request, refreshSession, signOut })(topics)).rejects.toBe(
            refused,
        )
        expect(request).toHaveBeenCalledTimes(2)
        expect(refreshSession).toHaveBeenCalledTimes(1)
        expect(signOut).toHaveBeenCalledTimes(1)
    })

    it("leaves other failures to the live client's backoff", async () => {
        const failure = new Error("network")
        const request = vi.fn().mockRejectedValue(failure)
        const refreshSession = vi.fn()
        const signOut = vi.fn()
        await expect(liveTicketWithSessionRetry({ request, refreshSession, signOut })(topics)).rejects.toBe(
            failure,
        )
        expect(refreshSession).not.toHaveBeenCalled()
        expect(signOut).not.toHaveBeenCalled()
    })
})
