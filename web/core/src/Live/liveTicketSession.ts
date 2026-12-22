import type { LiveTicket, LiveTopicRef } from "./LiveClient"

/**
 * True when a failed GraphQL call was refused UNAUTHENTICATED (Apollo's
 * error, or any error carrying GraphQL errors). Read structurally.
 */
export function isUnauthenticatedError(error: unknown): boolean {
    const errors =
        (error as { graphQLErrors?: unknown; errors?: unknown } | null)?.graphQLErrors ??
        (error as { errors?: unknown } | null)?.errors
    return (
        Array.isArray(errors) &&
        errors.some(
            (entry) =>
                (entry as { extensions?: { code?: unknown } } | null)?.extensions?.code === "UNAUTHENTICATED",
        )
    )
}

export interface LiveTicketSessionOptions {
    /** One liveTicket request with the current token. Must not sign out by itself on UNAUTHENTICATED. */
    request: (topics: LiveTopicRef[]) => Promise<LiveTicket | null>
    /**
     * Forces one session refresh and answers the new access token, or null
     * when the session cannot be refreshed (signed out, revoked). Undefined
     * when the auth client cannot refresh (local mode).
     */
    refreshSession?: () => Promise<string | null>
    /** Signs the page out: the error says the session has ended. */
    signOut: () => Promise<void>
}

/**
 * liveTicket refuses an ended session with UNAUTHENTICATED (docs/live.md).
 * The access token may just be stale (it expired, or the server's view
 * moved on), so before treating that as "sign in again" this refreshes the
 * session once and retries. A signed-out or revoked session's refresh fails,
 * and the page is signed out, which stops the live client.
 */
export function liveTicketWithSessionRetry(
    options: LiveTicketSessionOptions,
): (topics: LiveTopicRef[]) => Promise<LiveTicket | null> {
    return async (topics) => {
        try {
            return await options.request(topics)
        } catch (error) {
            if (!isUnauthenticatedError(error)) throw error
            const token = options.refreshSession !== undefined ? await options.refreshSession() : null
            if (token === null) {
                await options.signOut()
                throw error
            }
            try {
                return await options.request(topics)
            } catch (retryError) {
                if (isUnauthenticatedError(retryError)) await options.signOut()
                throw retryError
            }
        }
    }
}

/**
 * Who a token belongs to: the JWT's `sub`, or the token itself when it is
 * not a JWT (local mode); null when signed out. Token refreshes keep it.
 */
export function liveIdentityOf(token: string | null): string | null {
    if (token === null) return null
    const payload = token.split(".")[1]
    if (payload === undefined) return token
    try {
        const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/"))
        const sub = (JSON.parse(json) as { sub?: unknown }).sub
        return typeof sub === "string" ? sub : token
    } catch {
        return token
    }
}

export interface ReconnectOnUserChangeOptions {
    /** The live client (only `reconnect` is used). */
    client: { reconnect(): void }
    /** The auth client's token-change subscription. */
    onAuthStateChange: (callback: (token: string | null) => void) => () => void
    /** The current token, to know who the stream started for. */
    getToken: () => Promise<string | null>
}

/**
 * Drops the live stream whenever the signed-in user changes (sign-out,
 * another user signing in, guest to account), so a stream opened with one
 * user's ticket never keeps delivering to the next user in the same tab,
 * whether or not the server's disconnect reached the relay. A token refresh
 * for the same user changes nothing. Returns the unsubscribe function.
 */
export function reconnectOnUserChange(options: ReconnectOnUserChangeOptions): () => void {
    let identity: string | null | undefined
    const stop = options.onAuthStateChange((token) => {
        const next = liveIdentityOf(token)
        if (identity !== undefined && next !== identity) options.client.reconnect()
        identity = next
    })
    void options
        .getToken()
        .then((token) => {
            identity ??= liveIdentityOf(token)
        })
        .catch(() => undefined)
    return stop
}
