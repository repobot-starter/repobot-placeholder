import crypto from "node:crypto"
import { SignJWT } from "jose"
import { RpcError } from "../../../Utils/RpcError.js"
import { builtinAuthJwtSecret } from "../TokenVerifier.js"

/**
 * Development sign-in through the platform's shared OAuth client (the
 * platform's DevSigninBroker). The platform lists in
 * AUTH_OAUTH_BROKER_PROVIDERS the providers this environment signs in to
 * through its broker: development environments only, and only while the
 * customer has no client of their own for the provider. The shared client
 * secret never reaches this environment; the broker runs the provider leg:
 *
 * 1. /{provider}/start redirects to {proxy}/{provider}/broker/start with a
 *    request signed by this environment's broker key (origin, the flow's
 *    own state JWT, scopes).
 * 2. After the provider, the broker redirects to /{provider}/callback with
 *    the state untouched and a one-time broker_code.
 * 3. The callback verifies the state as always and redeems the code at
 *    {proxy}/broker/redeem (a server-to-server call signed with the broker
 *    key), receiving the provider's token response, which the provider
 *    definition turns into a profile exactly as for its own code exchange.
 *
 * The broker key is HKDF-SHA256 of AUTH_JWT_SECRET (the platform minted
 * the secret and derives the same key); the JWT secret itself never signs
 * broker traffic. Start requests carry a one-time jti; the redeem bearer
 * names the code it redeems (code_hash). On the platform side the person
 * also passes a Spaceboy page and click, bound to the browser by a cookie.
 */

const BROKER_KEY_INFO = "spaceboy-oauth-broker.v1"
const BROKER_START_AUDIENCE = "spaceboy-oauth-broker"
const BROKER_REDEEM_AUDIENCE = "spaceboy-oauth-broker-redeem"
const BROKER_REVOKE_AUDIENCE = "spaceboy-oauth-broker-revoke"
const REDEEM_TIMEOUT_MS = 10_000

/** The provider's token-endpoint answer as the broker relays it. */
export interface BrokeredTokenResponse {
    access_token: string
    token_type?: string
    scope?: string
    id_token?: string
    refresh_token?: string
    expires_in?: number
}

/** HKDF-SHA256 of AUTH_JWT_SECRET (at least 32 bytes); always a 32-byte key. */
export function brokerKey(): Uint8Array {
    const secret = builtinAuthJwtSecret()
    if (secret.length < 32) {
        throw new RpcError("FAILED_PRECONDITION", "AUTH_JWT_SECRET is shorter than 32 bytes.")
    }
    const key = new Uint8Array(crypto.hkdfSync("sha256", secret, Buffer.alloc(0), BROKER_KEY_INFO, 32))
    if (key.length !== 32) {
        throw new RpcError("INTERNAL", "Broker key derivation failed.")
    }
    return key
}

function sha256Hex(value: string): string {
    return crypto.createHash("sha256").update(value).digest("hex")
}

function proxyBaseUrl(): string | undefined {
    const proxyUrl = (process.env.AUTH_OAUTH_PROXY_URL ?? "").trim().replace(/\/$/, "")
    return proxyUrl === "" ? undefined : proxyUrl
}

function authOrigin(): string {
    const authPublicUrl = (process.env.AUTH_PUBLIC_URL ?? "").trim().replace(/\/$/, "")
    if (authPublicUrl === "") {
        throw new RpcError(
            "FAILED_PRECONDITION",
            "AUTH_PUBLIC_URL is not configured; it is required for OAuth sign-in.",
        )
    }
    return authPublicUrl
}

/**
 * Whether this environment signs in to the provider through the platform's
 * broker. A client of the environment's own always wins, so a stale list
 * can never route around credentials the customer connected.
 */
export function isBrokeredProvider(provider: string, hasOwnClient: boolean): boolean {
    if (hasOwnClient || proxyBaseUrl() === undefined || (process.env.AUTH_JWT_SECRET ?? "") === "") {
        return false
    }
    return (process.env.AUTH_OAUTH_BROKER_PROVIDERS ?? "")
        .split(",")
        .map((entry) => entry.trim())
        .includes(provider)
}

/** Where /{provider}/start sends the browser for a brokered provider. */
export async function brokerStartUrl(params: {
    provider: string
    state: string
    scope: string
}): Promise<URL> {
    const base = proxyBaseUrl()
    if (base === undefined) {
        throw new RpcError("FAILED_PRECONDITION", "Sign-in is not configured for this environment.")
    }
    const request = await new SignJWT({
        origin: authOrigin(),
        state: params.state,
        provider: params.provider,
        scope: params.scope,
    })
        .setProtectedHeader({ alg: "HS256", typ: "JWT" })
        .setAudience(BROKER_START_AUDIENCE)
        // One flow per request: the broker refuses a jti it has seen.
        .setJti(crypto.randomBytes(18).toString("base64url"))
        .setIssuedAt()
        .setExpirationTime("10m")
        .sign(brokerKey())
    const url = new URL(`${base}/${params.provider}/broker/start`)
    url.searchParams.set("request", request)
    return url
}

/** Redeems the broker's one-time code for the provider's token response. */
export async function redeemBrokerCode(params: {
    provider: string
    code: string
}): Promise<BrokeredTokenResponse> {
    const base = proxyBaseUrl()
    if (base === undefined) {
        throw new RpcError("FAILED_PRECONDITION", "Sign-in is not configured for this environment.")
    }
    // Bound to this one code: a leaked bearer redeems nothing else.
    const bearer = await new SignJWT({ origin: authOrigin(), code_hash: sha256Hex(params.code) })
        .setProtectedHeader({ alg: "HS256", typ: "JWT" })
        .setAudience(BROKER_REDEEM_AUDIENCE)
        .setIssuedAt()
        .setExpirationTime("60s")
        .sign(brokerKey())
    let response: Response
    try {
        response = await fetch(`${base}/broker/redeem`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` },
            body: JSON.stringify({ code: params.code }),
            signal: AbortSignal.timeout(REDEEM_TIMEOUT_MS),
        })
    } catch (error) {
        throw new RpcError("UNAVAILABLE", "The sign-in service did not answer. Try again.", { cause: error })
    }
    if (!response.ok) {
        throw new RpcError(
            "UNAUTHENTICATED",
            `The sign-in could not be completed (broker ${response.status}). Sign in again.`,
        )
    }
    const body = (await response.json()) as Record<string, unknown>
    if (
        body.provider !== params.provider ||
        typeof body.access_token !== "string" ||
        body.access_token === ""
    ) {
        throw new RpcError("UNAUTHENTICATED", "The sign-in could not be completed. Sign in again.")
    }
    return {
        access_token: body.access_token,
        ...(typeof body.token_type === "string" ? { token_type: body.token_type } : {}),
        ...(typeof body.scope === "string" ? { scope: body.scope } : {}),
        ...(typeof body.id_token === "string" ? { id_token: body.id_token } : {}),
        ...(typeof body.refresh_token === "string" ? { refresh_token: body.refresh_token } : {}),
        ...(typeof body.expires_in === "number" ? { expires_in: body.expires_in } : {}),
    }
}

/**
 * Asks the platform's broker to revoke, at the provider, a token its
 * shared client issued (GitHub's revoke needs the client secret, which
 * never reaches this environment). Best effort: throws on failure, the
 * caller logs and carries on.
 */
export async function revokeBrokeredToken(params: { provider: string; accessToken: string }): Promise<void> {
    const base = proxyBaseUrl()
    if (base === undefined || (process.env.AUTH_JWT_SECRET ?? "") === "") {
        throw new RpcError("FAILED_PRECONDITION", "No broker to revoke through.")
    }
    const bearer = await new SignJWT({ origin: authOrigin(), token_hash: sha256Hex(params.accessToken) })
        .setProtectedHeader({ alg: "HS256", typ: "JWT" })
        .setAudience(BROKER_REVOKE_AUDIENCE)
        .setIssuedAt()
        .setExpirationTime("60s")
        .sign(brokerKey())
    const response = await fetch(`${base}/broker/revoke`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ provider: params.provider, token: params.accessToken }),
        signal: AbortSignal.timeout(REDEEM_TIMEOUT_MS),
    })
    if (!response.ok) {
        throw new RpcError("UNAVAILABLE", `The broker did not revoke the token (${response.status}).`)
    }
}
