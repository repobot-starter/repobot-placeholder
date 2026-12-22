import crypto from "node:crypto"
import { eq, sql } from "drizzle-orm"
import { decodeJwt } from "jose"
import { identityDb } from "../../../Data/IdentityDatabase.js"
import { appleTokensTable } from "../AppleTokenTable.js"
import { builtinAuthJwtSecret } from "../TokenVerifier.js"
import { APPLE_ISSUER, appleSigninConfig, mintAppleClientSecret } from "./OAuthProviders.js"

/**
 * Sign in with Apple token revocation (App Store guideline 5.1.1(v): an app
 * that offers Sign in with Apple revokes the user's tokens when they delete
 * their account, through Apple's /auth/revoke).
 *
 * Revoking needs a token Apple issued, so a sign-in with Apple keeps the
 * refresh token Apple returned (web flow: the code exchange; native flow:
 * the app sends its authorization code and it is exchanged here), encrypted,
 * one per identity, the newest. It is never used to sign anyone in.
 *
 * Gaps, both logged at deletion: an identity whose Apple sign-ins all
 * predate this code, or a native app that sends no authorization code, has
 * no token to revoke (the person can remove the app under Sign in with Apple
 * at account.apple.com); a token stored under an AUTH_JWT_SECRET that has
 * since rotated cannot be decrypted.
 */

const APPLE_REQUEST_TIMEOUT_MS = 5_000

/** The token-encryption key: HKDF of AUTH_JWT_SECRET, so the JWT secret itself never encrypts data. */
function tokenKey(): Buffer {
    return Buffer.from(
        crypto.hkdfSync("sha256", builtinAuthJwtSecret(), Buffer.alloc(0), "auth_apple_tokens.v1", 32),
    )
}

export function encryptAppleToken(plaintext: string): string {
    const iv = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv("aes-256-gcm", tokenKey(), iv)
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()])
    return ["v1", iv, cipher.getAuthTag(), ciphertext]
        .map((part) => (typeof part === "string" ? part : part.toString("base64url")))
        .join(".")
}

export function decryptAppleToken(stored: string): string | undefined {
    const [version, iv, tag, ciphertext] = stored.split(".")
    if (version !== "v1" || iv === undefined || tag === undefined || ciphertext === undefined) {
        return undefined
    }
    try {
        const decipher = crypto.createDecipheriv("aes-256-gcm", tokenKey(), Buffer.from(iv, "base64url"))
        decipher.setAuthTag(Buffer.from(tag, "base64url"))
        return Buffer.concat([
            decipher.update(Buffer.from(ciphertext, "base64url")),
            decipher.final(),
        ]).toString("utf8")
    } catch {
        return undefined
    }
}

/** Keeps the identity's newest Apple refresh token (replacing an older one). */
export async function saveAppleRefreshToken(
    authSubject: string,
    token: { refreshToken: string; clientId: string },
): Promise<void> {
    const refreshTokenEncrypted = encryptAppleToken(token.refreshToken)
    await identityDb
        .insert(appleTokensTable)
        .values({ authSubject, clientId: token.clientId, refreshTokenEncrypted })
        .onConflictDoUpdate({
            target: appleTokensTable.authSubject,
            set: { clientId: token.clientId, refreshTokenEncrypted, rowUpdatedAt: sql`now()` },
        })
}

async function appleClientSecret(clientId: string): Promise<string> {
    const { teamId, keyId, privateKeyPem } = appleSigninConfig()
    return await mintAppleClientSecret({ teamId, clientId, keyId, privateKeyPem })
}

/**
 * Native sign-in: exchanges the app's one-time authorization code for the
 * refresh token, as the client the app signed in as (its bundle id). The
 * code travels separately from the verified identity token, so the token
 * is kept only when the id_token Apple returns with it names the same
 * person (`sub` equal to `expectedSubject`): a code from someone else's
 * sign-in never lands on this identity. Best effort: undefined (and a log
 * line) on any failure, and the sign-in proceeds; only revocation at
 * deletion depends on it.
 */
export async function exchangeAppleAuthorizationCode(params: {
    code: string
    clientId: string
    expectedSubject: string
}): Promise<{ refreshToken: string; clientId: string } | undefined> {
    try {
        const response = await fetch(`${APPLE_ISSUER}/auth/token`, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
                client_id: params.clientId,
                client_secret: await appleClientSecret(params.clientId),
                code: params.code,
                grant_type: "authorization_code",
            }),
            signal: AbortSignal.timeout(APPLE_REQUEST_TIMEOUT_MS),
        })
        if (!response.ok) {
            logAppleEvent("auth.apple.code_exchange_failed", { status: response.status })
            return undefined
        }
        const body = (await response.json()) as { refresh_token?: unknown; id_token?: unknown }
        // Straight from Apple's token endpoint over TLS, so its claims are
        // Apple's (OpenID Connect Core 3.1.3.7); only `sub` matters here.
        let subject: unknown
        try {
            subject = typeof body.id_token === "string" ? decodeJwt(body.id_token).sub : undefined
        } catch {
            subject = undefined
        }
        if (subject !== params.expectedSubject) {
            logAppleEvent("auth.apple.code_exchange_failed", {
                status: response.status,
                reason: subject === undefined ? "no_id_token" : "subject_mismatch",
            })
            return undefined
        }
        if (typeof body.refresh_token !== "string" || body.refresh_token === "") {
            logAppleEvent("auth.apple.code_exchange_failed", {
                status: response.status,
                reason: "no_refresh_token",
            })
            return undefined
        }
        return { refreshToken: body.refresh_token, clientId: params.clientId }
    } catch (error) {
        logAppleEvent("auth.apple.code_exchange_failed", { error: errorName(error) })
        return undefined
    }
}

export type AppleRevokeOutcome = "REVOKED" | "NO_TOKEN" | "FAILED"

/**
 * Revokes the identity's stored Apple refresh token at Apple and forgets it.
 * Never throws: deleting an account must not wait on Apple. The row is
 * deleted whatever Apple answers (the identity it belongs to is being
 * deleted too).
 */
export async function revokeAppleTokens(authSubject: string): Promise<AppleRevokeOutcome> {
    const [row] = await identityDb
        .select()
        .from(appleTokensTable)
        .where(eq(appleTokensTable.authSubject, authSubject))
    if (row === undefined) {
        return "NO_TOKEN"
    }
    let outcome: AppleRevokeOutcome = "FAILED"
    try {
        const refreshToken = decryptAppleToken(row.refreshTokenEncrypted)
        if (refreshToken === undefined) {
            logAppleEvent("auth.apple.revoke_failed", { reason: "undecryptable" })
        } else {
            const response = await fetch(`${APPLE_ISSUER}/auth/revoke`, {
                method: "POST",
                headers: { "Content-Type": "application/x-www-form-urlencoded" },
                body: new URLSearchParams({
                    client_id: row.clientId,
                    client_secret: await appleClientSecret(row.clientId),
                    token: refreshToken,
                    token_type_hint: "refresh_token",
                }),
                signal: AbortSignal.timeout(APPLE_REQUEST_TIMEOUT_MS),
            })
            if (response.ok) {
                outcome = "REVOKED"
            } else {
                logAppleEvent("auth.apple.revoke_failed", { status: response.status })
            }
        }
    } catch (error) {
        logAppleEvent("auth.apple.revoke_failed", { error: errorName(error) })
    }
    await identityDb.delete(appleTokensTable).where(eq(appleTokensTable.authSubject, authSubject))
    return outcome
}

function logAppleEvent(event: string, detail: Record<string, unknown>): void {
    console.warn(JSON.stringify({ event, ...detail }))
}

function errorName(error: unknown): string {
    return error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 200) : "unknown"
}
