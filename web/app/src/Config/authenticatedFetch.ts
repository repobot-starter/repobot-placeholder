import { authenticatedFetch as authenticatedFetchWith, type AuthenticatedFetchOptions } from "@base/core"
import { runtime, sandboxAutoSignIn } from "./Runtime"

/**
 * `fetch` for the project's own HTTP functions: bearer session token plus
 * one-shot 401 recovery (see `authenticatedFetch` in @base/core). Never build
 * an `Authorization` header at a call site.
 */
export function authenticatedFetch(
    input: RequestInfo | URL,
    init: RequestInit = {},
    options: AuthenticatedFetchOptions = {},
): Promise<Response> {
    return authenticatedFetchWith(input, init, options, {
        authClient: runtime.authClient,
        recoverSandboxSession: () => sandboxAutoSignIn.recover(),
        fetch: (...args) => globalThis.fetch(...args),
    })
}
