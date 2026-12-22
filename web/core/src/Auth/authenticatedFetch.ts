import type { AuthClient } from "./AuthClient"

/**
 * The blessed way to call one of the project's own HTTP functions (an
 * `onRequest` endpoint that checks the session) from the browser. It attaches
 * the signed-in session token and runs the same one-shot recovery the GraphQL
 * client and the documents helper run: previews share one browser origin, so
 * the persisted token can belong to a DIFFERENT project; on a 401 the stale
 * session is dropped (sandbox sign-in re-minted, else an anonymous guest) and
 * the request is retried once. A retry that still fails returns its own
 * response; the caller handles non-2xx as with `fetch`.
 *
 * Pages call the app's bound `authenticatedFetch` (web/app/src/Config/authenticatedFetch.ts),
 * which supplies the runtime's auth client. Never build an `Authorization` header at a call
 * site: scripts/check-auth-plumbing.mjs blocks it, and this file is the sanctioned place for it.
 */
export interface AuthenticatedFetchDeps {
    authClient: AuthClient
    recoverSandboxSession: () => Promise<boolean>
    fetch: typeof fetch
}

export interface AuthenticatedFetchOptions {
    /**
     * Sign visitors in as anonymous guests when there is no session, for
     * endpoints that accept guests. Default false: a signed-out call throws.
     */
    guest?: boolean
}

export async function authenticatedFetch(
    input: RequestInfo | URL,
    init: RequestInit = {},
    options: AuthenticatedFetchOptions = {},
    deps: AuthenticatedFetchDeps,
): Promise<Response> {
    const guest = options.guest === true
    // A request body can be consumed once; clone before the first send so a retry can resend it.
    const request = new Request(input, init)
    const retryRequest = request.clone()
    const response = await deps.fetch(await withSession(request, deps.authClient, guest))
    if (response.status !== 401 || !(await recoverSession(deps, guest))) {
        return response
    }
    return await deps.fetch(await withSession(retryRequest, deps.authClient, guest))
}

async function withSession(request: Request, authClient: AuthClient, guest: boolean): Promise<Request> {
    let token = await authClient.getToken()
    if (token === null && guest) {
        await authClient.signInAnonymously()
        token = await authClient.getToken()
    }
    if (token === null) {
        throw new Error("Sign in to call this endpoint.")
    }
    const headers = new Headers(request.headers)
    headers.set("Authorization", `Bearer ${token}`)
    return new Request(request, { headers })
}

async function recoverSession(deps: AuthenticatedFetchDeps, guest: boolean): Promise<boolean> {
    try {
        if (await deps.recoverSandboxSession()) {
            return true
        }
    } catch {
        // Recovery is best-effort; fall through.
    }
    try {
        await deps.authClient.signOut()
        if (!guest) {
            return false
        }
        await deps.authClient.signInAnonymously()
        return (await deps.authClient.getToken()) !== null
    } catch {
        return false
    }
}
