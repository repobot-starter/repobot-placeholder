import { decodeJwt, jwtVerify, type JWTPayload } from "jose"
import { isEmulator, isTest } from "../../Utils/Environment.js"
import { RpcError } from "../../Utils/RpcError.js"
import { guestEmailForSubject, isAnonymousClaim } from "./GuestIdentity.js"
import { TestSessionClaims, testSessionFromClaims } from "./TestSession.js"

/**
 * The identity claims extracted from a verified bearer token.
 */
export interface VerifiedToken {
    authSubject: string
    email: string
    /** True for anonymous (guest) sessions (the is_anonymous claim). */
    isAnonymous?: boolean
    /**
     * Set only for a platform-minted TEST session (TestSession.ts): a test
     * persona on a development app, never a real person.
     */
    testSession?: TestSessionClaims
    /** The built-in auth sign-in session (refresh-token family): the `sid` claim, when present. */
    sessionId?: string
}

export interface TokenVerifier {
    verify(token: string): Promise<VerifiedToken>
}

/**
 * Verifies HS256 tokens signed with LOCAL_AUTH_SECRET (issued by
 * `npm run bootstrap:env` for local development).
 *
 * SAFETY: this verifier only exists for the emulator and tests. Constructing
 * it anywhere else throws, so a deployment misconfigured with AUTH_MODE=local
 * crashes at boot instead of accepting locally-forgeable tokens.
 */
export class LocalTokenVerifier implements TokenVerifier {
    private readonly secret: Uint8Array

    constructor() {
        if (!isEmulator() && !isTest()) {
            throw new Error(
                "AUTH_MODE=local is only allowed inside the Firebase emulator or tests. " +
                    "Deployed environments must set AUTH_MODE=builtin (see env.manifest.json).",
            )
        }

        const secretHex = process.env.LOCAL_AUTH_SECRET
        if (secretHex === undefined || secretHex === "") {
            throw new Error(
                "LOCAL_AUTH_SECRET is not set. Run `npm run bootstrap:env` at the repo root " +
                    "to generate firebase/functions/.env.local.",
            )
        }
        this.secret = Buffer.from(secretHex, "hex")
    }

    async verify(token: string): Promise<VerifiedToken> {
        try {
            const { payload } = await jwtVerify(token, this.secret, { algorithms: ["HS256"] })
            return verifiedTokenFromClaims(payload)
        } catch (error) {
            if (error instanceof RpcError) throw error
            const diagnosis = diagnoseLocalTokenFailure(token, error)
            console.warn(JSON.stringify({ event: "auth.local_token_rejected", ...diagnosis.log }))
            throw new RpcError("UNAUTHENTICATED", `Invalid local auth token: ${diagnosis.message}`, {
                cause: error,
            })
        }
    }
}

/** Why the local server refused a bearer token. */
export type LocalTokenFailureReason =
    | "expired"
    | "test_session_for_deployed_environment"
    | "deployed_sign_in_token"
    | "different_local_secret"
    | "malformed"

const RESIGN_IN =
    "Sign out and sign in again with the local dev sign-in (native Sandbox builds: relaunch the app, which " +
    "replaces a saved session that is not the bundle's current dev token)."

/**
 * Names the cause of a refused local token, and what fixes it, so the next
 * screen that shows "Invalid local auth token" says which case it was. The
 * causes (a `spaceboy app signin` test-session token aimed at the local
 * server, a session saved before LOCAL_AUTH_SECRET changed or while the app
 * pointed at a deployed backend, an expired short-lived token) all looked
 * identical before. Reads only the token's unverified claims for the
 * diagnosis; the token itself is never logged or echoed.
 */
export function diagnoseLocalTokenFailure(
    token: string,
    error: unknown,
): { reason: LocalTokenFailureReason; message: string; log: Record<string, unknown> } {
    const claims = unverifiedClaims(token)
    const rawCode = (error as { code?: unknown } | undefined)?.code
    const joseCode = typeof rawCode === "string" ? rawCode : undefined
    const iss = typeof claims?.iss === "string" ? claims.iss : undefined
    const aud = typeof claims?.aud === "string" ? claims.aud : undefined
    const exp = typeof claims?.exp === "number" ? claims.exp : undefined
    const result = (reason: LocalTokenFailureReason, message: string) => ({
        reason,
        message: `${message} [reason: ${reason}]`,
        log: { reason, joseCode, iss, aud, exp },
    })

    if (claims === undefined) {
        return result("malformed", `the bearer value is not a JWT. ${RESIGN_IN}`)
    }
    // jose checks the signature before the claims, so an expiry error means
    // the token was signed with THIS server's secret and simply ran out.
    if (joseCode === "ERR_JWT_EXPIRED") {
        const when = exp !== undefined ? ` at ${new Date(exp * 1000).toISOString()}` : ""
        const testSessionNote =
            iss === "spaceboy-test-session" ? " Test sessions are short-lived and have no refresh token." : ""
        return result("expired", `it expired${when}.${testSessionNote} ${RESIGN_IN}`)
    }
    if (iss === "spaceboy-test-session") {
        return result(
            "test_session_for_deployed_environment",
            "it is a test-session token from `spaceboy app signin --persona`, signed for the deployed " +
                `environment "${aud ?? "unknown"}"; this local server only accepts tokens signed with its own ` +
                "LOCAL_AUTH_SECRET. To test as a persona, point the app at the deployed development " +
                `environment (\`spaceboy url\`). To keep using this local server: ${RESIGN_IN}`,
        )
    }
    if (iss === "builtin-auth") {
        return result(
            "deployed_sign_in_token",
            "it was issued by a deployed environment's sign-in, not by this local server: the app is sending " +
                `a session saved while it pointed at a deployed backend. ${RESIGN_IN}`,
        )
    }
    if (joseCode === "ERR_JWS_SIGNATURE_VERIFICATION_FAILED") {
        return result(
            "different_local_secret",
            "it was signed with a different LOCAL_AUTH_SECRET (another checkout, or `npm run bootstrap:env` " +
                "regenerated the secret after this session was saved). Native apps: rebuild the Sandbox " +
                `scheme or flavor so the current dev token is stamped. ${RESIGN_IN}`,
        )
    }
    return result(
        "malformed",
        `the token could not be verified (${joseCode ?? "unknown error"}). ${RESIGN_IN}`,
    )
}

function unverifiedClaims(token: string): JWTPayload | undefined {
    try {
        return decodeJwt(token)
    } catch {
        return undefined
    }
}

/**
 * Verifies JWTs minted by the built-in auth service (see
 * BuiltinAuth/AuthTokenService.ts). Both sides share the per-environment
 * AUTH_JWT_SECRET, so verification is in-process — no network round trip.
 */
export class BuiltinTokenVerifier implements TokenVerifier {
    private readonly secret: Uint8Array

    constructor() {
        this.secret = builtinAuthJwtSecret()
    }

    async verify(token: string): Promise<VerifiedToken> {
        try {
            const { payload } = await jwtVerify(token, this.secret, { algorithms: ["HS256"] })
            return verifiedTokenFromClaims(payload)
        } catch (error) {
            if (error instanceof RpcError) throw error
            throw new RpcError("UNAUTHENTICATED", "Invalid auth token.", { cause: error })
        }
    }
}

/**
 * The HS256 key AUTH_JWT_SECRET carries (hex-encoded). Shared by the minting
 * side (AuthTokenService) and the verifying side (BuiltinTokenVerifier).
 */
export function builtinAuthJwtSecret(): Uint8Array {
    const secretHex = process.env.AUTH_JWT_SECRET
    if (secretHex === undefined || secretHex === "") {
        throw new RpcError(
            "FAILED_PRECONDITION",
            "AUTH_JWT_SECRET is not set; it is required when AUTH_MODE=builtin. " +
                "Deploys with the AUTH capability receive it from the platform.",
        )
    }
    return Buffer.from(secretHex, "hex")
}

function verifiedTokenFromClaims(payload: JWTPayload): VerifiedToken {
    const sub = payload.sub
    const email = payload.email
    // Purpose-scoped tokens (e.g. the MFA challenge JWT — see
    // BuiltinAuthService) are never access tokens: they grant exactly the
    // endpoint that checks their purpose, nothing else.
    if (payload.purpose !== undefined) {
        throw new RpcError("UNAUTHENTICATED", "Token is not an access token.")
    }
    if (typeof sub !== "string" || sub.length === 0) {
        throw new RpcError("UNAUTHENTICATED", "Token is missing the sub claim.")
    }
    const testSession = testSessionFromClaims(payload, typeof email === "string" ? email : undefined)
    if (testSession !== undefined) {
        if (isAnonymousClaim(payload.is_anonymous)) {
            throw new RpcError("UNAUTHENTICATED", "Malformed test session.")
        }
        return { authSubject: sub, email: (email as string).trim().toLowerCase(), testSession }
    }
    const sessionId =
        typeof payload.sid === "string" && payload.sid.length > 0 && payload.sid.length <= 64
            ? { sessionId: payload.sid }
            : {}
    if (typeof email === "string" && email.length > 0) {
        return { authSubject: sub, email, isAnonymous: isAnonymousClaim(payload.is_anonymous), ...sessionId }
    }
    // Anonymous (guest) sessions carry no email; key them by a synthetic one.
    if (isAnonymousClaim(payload.is_anonymous)) {
        return { authSubject: sub, email: guestEmailForSubject(sub), isAnonymous: true, ...sessionId }
    }
    throw new RpcError("UNAUTHENTICATED", "Token is missing the email claim.")
}

let tokenVerifier: TokenVerifier | undefined

/**
 * Returns the process-wide token verifier for the configured AUTH_MODE.
 */
export function getTokenVerifier(): TokenVerifier {
    if (tokenVerifier === undefined) {
        const authMode = process.env.AUTH_MODE ?? "builtin"
        switch (authMode) {
            case "local":
                tokenVerifier = new LocalTokenVerifier()
                break
            case "builtin":
                tokenVerifier = new BuiltinTokenVerifier()
                break
            default:
                throw new Error(`Unknown AUTH_MODE "${authMode}"; expected "local" or "builtin".`)
        }
    }
    return tokenVerifier
}

/** Test-only: clears the cached verifier so suites can switch AUTH_MODE. */
export function resetTokenVerifierForTests(): void {
    tokenVerifier = undefined
}
