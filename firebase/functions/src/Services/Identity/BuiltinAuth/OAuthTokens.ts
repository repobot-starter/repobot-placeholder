import crypto from "node:crypto"
import { and, eq, sql } from "drizzle-orm"
import { identityDb } from "../../../Data/IdentityDatabase.js"
import { oauthTokensTable } from "../OAuthTokenTable.js"
import { builtinAuthJwtSecret } from "../TokenVerifier.js"
import { isBrokeredProvider, revokeBrokeredToken } from "./OAuthBroker.js"
import type { OAuthProviderKey } from "./OAuthProviders.js"

/**
 * The signed-in user's provider access token, for app code that calls the
 * provider's API as that user (a GitHub app listing the user's repos):
 *
 *     const token = await getOAuthAccessToken(principal.authSubject, "github")
 *
 * Opt-in: a sign-in keeps the token the provider issued (encrypted, one
 * per (identity, provider), the newest) only when the app declares
 * repobot.deploy.json "authScopes" for that provider (the platform sets
 * <PREFIX>_SIGNIN_SCOPES from it). The scopes are the sign-in scopes plus
 * those; a user who signed in before a scope was added has a token without
 * it until they sign in again. Account deletion revokes the token at the
 * provider where it can, then deletes it. Server-side only: never send the
 * token to a browser.
 */
export interface OAuthAccessToken {
    accessToken: string
    /** The scopes the provider granted (or, if it did not say, requested). */
    scopes: string[]
    /** When the provider said the token expires; undefined = no expiry given (GitHub OAuth apps). */
    expiresAt?: Date
}

/** What a sign-in hands over to be kept. */
export interface OAuthProviderToken {
    accessToken: string
    refreshToken?: string
    /** Space- or comma-separated, as the provider returned it. */
    scope?: string
    /** Seconds from now, as the provider returned it. */
    expiresIn?: number
}

/** The token-encryption key: HKDF of AUTH_JWT_SECRET, so the JWT secret itself never encrypts data. */
function tokenKey(): Buffer {
    return Buffer.from(
        crypto.hkdfSync("sha256", builtinAuthJwtSecret(), Buffer.alloc(0), "auth_oauth_tokens.v1", 32),
    )
}

function encrypt(plaintext: string): string {
    const iv = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv("aes-256-gcm", tokenKey(), iv)
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()])
    return ["v1", iv, cipher.getAuthTag(), ciphertext]
        .map((part) => (typeof part === "string" ? part : part.toString("base64url")))
        .join(".")
}

function decrypt(stored: string): string | undefined {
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

function normalizeScopes(scope: string | undefined): string {
    return (scope ?? "")
        .split(/[\s,]+/)
        .filter((part) => part !== "")
        .join(" ")
}

/** The env naming the app's extra scopes per provider; only these providers keep tokens. */
const SCOPES_ENV_BY_PROVIDER: Partial<Record<string, string>> = {
    github: "GITHUB_SIGNIN_SCOPES",
    google: "GOOGLE_SIGNIN_SCOPES",
}

/** Whether the app opted in to keeping this provider's tokens (it declares authScopes for it). */
export function keepsProviderTokens(provider: string): boolean {
    const scopesEnv = SCOPES_ENV_BY_PROVIDER[provider]
    return scopesEnv !== undefined && (process.env[scopesEnv] ?? "").trim() !== ""
}

/**
 * Keeps the identity's newest token for the provider (replacing an older
 * one) when the app opted in (keepsProviderTokens); otherwise forgets any
 * token kept before the app dropped its authScopes.
 */
export async function saveOAuthToken(
    authSubject: string,
    provider: OAuthProviderKey,
    token: OAuthProviderToken,
): Promise<void> {
    if (!keepsProviderTokens(provider)) {
        await identityDb
            .delete(oauthTokensTable)
            .where(
                and(eq(oauthTokensTable.authSubject, authSubject), eq(oauthTokensTable.provider, provider)),
            )
        return
    }
    const values = {
        accessTokenEncrypted: encrypt(token.accessToken),
        refreshTokenEncrypted: token.refreshToken !== undefined ? encrypt(token.refreshToken) : null,
        scopes: normalizeScopes(token.scope),
        expiresAt:
            token.expiresIn !== undefined && Number.isFinite(token.expiresIn)
                ? new Date(Date.now() + token.expiresIn * 1000)
                : null,
    }
    await identityDb
        .insert(oauthTokensTable)
        .values({ authSubject, provider, ...values })
        .onConflictDoUpdate({
            target: [oauthTokensTable.authSubject, oauthTokensTable.provider],
            set: { ...values, rowUpdatedAt: sql`now()` },
        })
}

/**
 * The identity's provider access token, or undefined when the person never
 * signed in with that provider (since tokens were kept), or the token cannot
 * be decrypted (AUTH_JWT_SECRET rotated since).
 */
export async function getOAuthAccessToken(
    authSubject: string,
    provider: OAuthProviderKey,
): Promise<OAuthAccessToken | undefined> {
    const [row] = await identityDb
        .select()
        .from(oauthTokensTable)
        .where(and(eq(oauthTokensTable.authSubject, authSubject), eq(oauthTokensTable.provider, provider)))
    if (row === undefined) {
        return undefined
    }
    const accessToken = decrypt(row.accessTokenEncrypted)
    if (accessToken === undefined) {
        return undefined
    }
    return {
        accessToken,
        scopes: row.scopes === "" ? [] : row.scopes.split(" "),
        ...(row.expiresAt !== null ? { expiresAt: row.expiresAt } : {}),
    }
}

const REVOKE_TIMEOUT_MS = 5_000

/**
 * Revokes one token at the provider. Google needs only the token. GitHub
 * needs the issuing OAuth app's secret: the environment's own client when
 * it has one, else the platform broker (the shared development client).
 */
async function revokeAtProvider(provider: string, accessToken: string): Promise<void> {
    if (provider === "google") {
        const response = await fetch("https://oauth2.googleapis.com/revoke", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ token: accessToken }),
            signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
        })
        if (!response.ok && response.status !== 400) {
            throw new Error(`google revoke ${response.status}`)
        }
        return
    }
    if (provider === "github") {
        const clientId = process.env.GITHUB_SIGNIN_CLIENT_ID ?? ""
        const clientSecret = process.env.GITHUB_SIGNIN_CLIENT_SECRET ?? ""
        if (clientId !== "" && clientSecret !== "") {
            const response = await fetch(
                `https://api.github.com/applications/${encodeURIComponent(clientId)}/token`,
                {
                    method: "DELETE",
                    headers: {
                        Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
                        Accept: "application/vnd.github+json",
                        "Content-Type": "application/json",
                        "User-Agent": "spaceboy-kernel",
                    },
                    body: JSON.stringify({ access_token: accessToken }),
                    signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
                },
            )
            if (!response.ok && response.status !== 404) {
                throw new Error(`github revoke ${response.status}`)
            }
            return
        }
        if (isBrokeredProvider("github", false)) {
            await revokeBrokeredToken({ provider, accessToken })
        }
    }
}

/**
 * Account deletion: revokes every kept provider token of the identity at
 * the provider where possible (best effort, logged), then forgets them.
 */
export async function deleteOAuthTokens(authSubject: string): Promise<void> {
    const rows = await identityDb
        .select()
        .from(oauthTokensTable)
        .where(eq(oauthTokensTable.authSubject, authSubject))
    for (const row of rows) {
        const accessToken = decrypt(row.accessTokenEncrypted)
        if (accessToken === undefined) {
            continue
        }
        await revokeAtProvider(row.provider, accessToken).catch((error: unknown) => {
            console.warn(
                JSON.stringify({
                    event: "auth.oauth.token_revoke_failed",
                    provider: row.provider,
                    error: String(error),
                }),
            )
        })
    }
    await identityDb.delete(oauthTokensTable).where(eq(oauthTokensTable.authSubject, authSubject))
}
