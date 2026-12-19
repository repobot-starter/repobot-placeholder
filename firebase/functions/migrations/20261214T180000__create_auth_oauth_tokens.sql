-- OAuth provider access tokens, kept so app code can call the provider's
-- API as the signed-in user (BuiltinAuth/OAuthTokens.ts). Matches
-- src/Services/Identity/OAuthTokenTable.ts exactly.
--
-- One row per (identity, provider): the token of the newest sign-in with
-- that provider, replacing an older one. Encrypted (AES-256-GCM, key derived
-- from AUTH_JWT_SECRET); never used to sign anyone in. Deleted with the
-- identity at account deletion.

CREATE TABLE auth_oauth_tokens (
    auth_subject text NOT NULL,
    provider text NOT NULL,
    row_created_at timestamptz NOT NULL DEFAULT now(),
    row_updated_at timestamptz NOT NULL DEFAULT now(),
    access_token_encrypted text NOT NULL,
    refresh_token_encrypted text,
    scopes text NOT NULL DEFAULT '',
    expires_at timestamptz,
    CONSTRAINT auth_oauth_tokens_pkey PRIMARY KEY (auth_subject, provider)
);
