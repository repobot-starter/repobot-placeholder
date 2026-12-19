import { pgTable, text, timestamp } from "drizzle-orm/pg-core"

/**
 * The auth_apple_tokens table (migration 20261214T120000): the Sign in with
 * Apple refresh token of each identity that signed in with Apple, kept only
 * so account deletion can revoke it (BuiltinAuth/AppleTokens.ts). Encrypted;
 * never used to sign anyone in.
 *
 * Defined here in the Identity service surface rather than with baseTable in
 * Data/, like AuthSessionTable.ts: a project refreshed onto this kernel keeps
 * its own Data/, and the services must compile against it.
 * Data/Identity/AppleToken.ts re-exports it for the drift check.
 */
export const appleTokensTable = pgTable("auth_apple_tokens", {
    // auth_identities.id: one token per identity, the newest.
    authSubject: text("auth_subject").primaryKey(),
    rowCreatedAt: timestamp("row_created_at", { withTimezone: true }).notNull().defaultNow(),
    rowUpdatedAt: timestamp("row_updated_at", { withTimezone: true }).notNull().defaultNow(),
    // The client the token was issued to: the Services ID (web) or the app's
    // bundle id (native). Apple's revoke must name the same one.
    clientId: text("client_id").notNull(),
    // AES-256-GCM, "v1.<iv>.<tag>.<ciphertext>" (base64url), key derived
    // from AUTH_JWT_SECRET.
    refreshTokenEncrypted: text("refresh_token_encrypted").notNull(),
})

export type AppleTokenRow = typeof appleTokensTable.$inferSelect
