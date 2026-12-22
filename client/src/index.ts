/**
 * The app's typed GraphQL client for scripts, CLIs, bots and desktop shells
 * (docs/clients.md). No browser APIs and no runtime dependencies: it uses the
 * global `fetch` of Node 20+, Bun and Deno.
 *
 *     import { createClient, CurrentUserDocument } from "@app/client"
 *     const client = createClient({ url: process.env.APP_GRAPHQL_URL!, token: process.env.APP_TOKEN! })
 *     const { currentUser } = await client.request(CurrentUserDocument)
 *
 * Authenticate with a personal access token (`sbat_...`, created in the
 * app's Settings or with `createAccessToken`). Never with a person's copied
 * session: a refresh token used from two places signs that person out
 * everywhere.
 */
import type { DocumentTypeDecoration } from "@graphql-typed-document-node/core"

export * from "./generated/graphql.js"

/** A GraphQL document the codegen typed (any `...Document` export). */
export type TypedDocument<TResult, TVariables> = DocumentTypeDecoration<TResult, TVariables> & {
    toString(): string
}

export interface ClientOptions {
    /** The app's GraphQL endpoint (its `graphql__request__api` function URL). */
    url: string
    /** A personal access token (`sbat_...`). Omit only for public fields. */
    token?: string
    /** Replaces the global fetch (tests, proxies, retries). */
    fetch?: typeof fetch
    /** Extra request headers. */
    headers?: Record<string, string>
    /** Aborts a request after this many milliseconds (default 30000). */
    timeoutMs?: number
}

export interface GraphqlErrorEntry {
    message: string
    path?: (string | number)[]
    extensions?: { code?: string; [key: string]: unknown }
}

/**
 * The request failed: an HTTP error (401 bad or revoked token, 403 refused,
 * for example a read-only token's mutation) or GraphQL errors in the body.
 * `code` is the first error's `extensions.code` (UNAUTHENTICATED,
 * PERMISSION_DENIED, NOT_FOUND, INVALID_ARGUMENT, ...).
 */
export class ClientError extends Error {
    readonly status: number
    readonly code: string | undefined
    readonly errors: GraphqlErrorEntry[]

    constructor(message: string, status: number, errors: GraphqlErrorEntry[]) {
        super(message)
        this.name = "ClientError"
        this.status = status
        this.errors = errors
        this.code = errors[0]?.extensions?.code
    }
}

export interface Client {
    /**
     * Runs one typed operation and returns its `data`. Throws ClientError on
     * any HTTP or GraphQL error, so a returned value is always complete.
     */
    request<TResult, TVariables>(
        document: TypedDocument<TResult, TVariables>,
        ...variables: TVariables extends Record<string, never> ? [] | [TVariables] : [TVariables]
    ): Promise<TResult>
}

export function createClient(options: ClientOptions): Client {
    const doFetch = options.fetch ?? globalThis.fetch
    if (typeof doFetch !== "function") {
        throw new Error("No fetch available: use Node 20+, Bun or Deno, or pass options.fetch.")
    }
    if (options.token !== undefined && !options.token.startsWith("sbat_")) {
        throw new Error(
            "options.token must be a personal access token (sbat_...). Create one in the app's Settings; never copy a session.",
        )
    }
    assertSecureUrl(options.url)
    const timeoutMs = options.timeoutMs ?? 30_000

    return {
        async request(document, ...rest) {
            const variables = rest[0]
            const headers: Record<string, string> = {
                "content-type": "application/json",
                accept: "application/json",
            }
            for (const [name, value] of Object.entries(options.headers ?? {})) {
                // The token option always decides the credential: a caller's
                // own Authorization header (any case) never rides alongside it.
                if (options.token !== undefined && name.toLowerCase() === "authorization") continue
                headers[name.toLowerCase()] = value
            }
            if (options.token !== undefined) {
                headers.authorization = `Bearer ${options.token}`
            }
            const response = await doFetch(options.url, {
                method: "POST",
                headers,
                body: JSON.stringify({ query: document.toString(), variables: variables ?? {} }),
                signal: AbortSignal.timeout(timeoutMs),
            })
            const text = await response.text()
            let body: {
                data?: unknown
                errors?: GraphqlErrorEntry[]
                error?: { code?: string; message?: string }
            }
            try {
                body = JSON.parse(text)
            } catch {
                throw new ClientError(
                    `HTTP ${response.status}: the endpoint did not answer with JSON (is the URL the app's GraphQL endpoint?)`,
                    response.status,
                    [],
                )
            }
            const errors = body.errors ?? (body.error !== undefined ? [toEntry(body.error)] : [])
            if (errors.length > 0) {
                throw new ClientError(errors[0].message, response.status, errors)
            }
            if (!response.ok || body.data === undefined || body.data === null) {
                throw new ClientError(
                    `HTTP ${response.status}: no data in the response.`,
                    response.status,
                    [],
                )
            }
            return body.data as never
        },
    }
}

/**
 * Refuses a URL that would send the token in clear text: https only, except
 * http to this machine (localhost, 127.0.0.1, ::1) for the local stack.
 */
function assertSecureUrl(url: string): void {
    let parsed: URL
    try {
        parsed = new URL(url)
    } catch {
        throw new Error(`Not a URL: ${url}`)
    }
    if (parsed.protocol === "https:") return
    const host = parsed.hostname.replace(/^\[|\]$/g, "")
    if (parsed.protocol === "http:" && (host === "localhost" || host === "127.0.0.1" || host === "::1"))
        return
    throw new Error(
        `Refusing ${parsed.protocol}//${parsed.host}: use the app's https:// endpoint (plain http is allowed only for localhost).`,
    )
}

/**
 * A client from the environment: APP_GRAPHQL_URL and APP_TOKEN (Node and Bun
 * read process.env; Deno needs --allow-env).
 */
export function createClientFromEnv(overrides: Partial<ClientOptions> = {}): Client {
    const env = readEnv()
    const url = overrides.url ?? env.APP_GRAPHQL_URL
    if (url === undefined || url === "") {
        throw new Error("Set APP_GRAPHQL_URL to the app's GraphQL endpoint.")
    }
    return createClient({ ...overrides, url, token: overrides.token ?? env.APP_TOKEN })
}

function readEnv(): Record<string, string | undefined> {
    const g = globalThis as {
        process?: { env: Record<string, string | undefined> }
        Deno?: { env: { toObject(): Record<string, string> } }
    }
    if (g.process?.env !== undefined) return g.process.env
    if (g.Deno !== undefined) return g.Deno.env.toObject()
    return {}
}

function toEntry(error: { code?: string; message?: string }): GraphqlErrorEntry {
    return { message: error.message ?? "Request failed.", extensions: { code: error.code } }
}
