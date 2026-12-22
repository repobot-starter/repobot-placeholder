-- Sign in with Apple refresh tokens, kept only so account deletion can
-- revoke them (App Store guideline 5.1.1(v); Apple's /auth/revoke). Matches
-- src/Services/Identity/AppleTokenTable.ts exactly.
--
-- One row per identity (auth_subject is the key): the newest token Apple
-- issued at a sign-in, with the client id it was issued to (the Services ID
-- for the web flow, the app's bundle id for native sign-in), because a
-- revoke must name the same client. The token is encrypted (AES-256-GCM,
-- key derived from AUTH_JWT_SECRET); it is never used to sign anyone in.

CREATE TABLE auth_apple_tokens (
    auth_subject text PRIMARY KEY,
    row_created_at timestamptz NOT NULL DEFAULT now(),
    row_updated_at timestamptz NOT NULL DEFAULT now(),
    client_id text NOT NULL,
    refresh_token_encrypted text NOT NULL
);
