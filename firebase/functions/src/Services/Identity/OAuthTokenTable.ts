import { pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core"

/**
 * The auth_oauth_tokens table (migration 20261214T180000): the provider
 * access token of each identity's newest OAuth sign-in per provider, kept
 * so app code can call the provider's API as the signed-in user
 * (BuiltinAuth/OAuthTokens.ts getOAuthAccessToken). Encrypted; never used to
 * sign anyone in. Apple's refresh token keeps its own table
 * (AppleTokenTable.ts): it exists only for revocation at account deletion.
 *
 * Defined in the Identity service surface like AppleTokenTable.ts, so a
 * project refreshed onto this kernel keeps compiling against its own Data/;
 * Data/Identity/OAuthToken.ts re-exports it for the drift check.
 */
export const oauthTokensTable = pgTable(
    "auth_oauth_tokens",
    {
        // auth_identities.id
        authSubject: text("auth_subject").notNull(),
        // OAuthProviderKey: "github", "google", ...
        provider: text("provider").notNull(),
        rowCreatedAt: timestamp("row_created_at", { withTimezone: true }).notNull().defaultNow(),
        rowUpdatedAt: timestamp("row_updated_at", { withTimezone: true }).notNull().defaultNow(),
        // AES-256-GCM, "v1.<iv>.<tag>.<ciphertext>" (base64url), key derived
        // from AUTH_JWT_SECRET.
        accessTokenEncrypted: text("access_token_encrypted").notNull(),
        refreshTokenEncrypted: text("refresh_token_encrypted"),
        // Space-separated scopes the provider granted (or, when it does not
        // say, the scopes requested).
        scopes: text("scopes").notNull().default(""),
        expiresAt: timestamp("expires_at", { withTimezone: true }),
    },
    (table) => [primaryKey({ name: "auth_oauth_tokens_pkey", columns: [table.authSubject, table.provider] })],
)

export type OAuthTokenRow = typeof oauthTokensTable.$inferSelect
