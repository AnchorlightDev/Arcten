-- OAuth sign-in for MCP clients such as Claude. Arcten is the authorization server:
--   oauth_clients              apps that registered themselves (public clients, PKCE only, no secret)
--   oauth_authorization_codes  one-time codes handed to the app after a person approves it
--   oauth_grants               one row per approved connection; holds the refresh token
-- The access token an app receives is an ordinary short-lived api_tokens row tied to its grant, so
-- the existing API token checks (organisation, scopes, expiry, revocation) apply to it unchanged.

CREATE TABLE oauth_clients (
    id            uuid PRIMARY KEY,
    name          text NOT NULL,
    redirect_uris text[] NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX oauth_clients_created ON oauth_clients(created_at);

CREATE TABLE oauth_grants (
    id                 uuid PRIMARY KEY,
    client_id          uuid NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
    user_id            uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    organization_id    uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    -- "read" or "manage": what the person chose on the consent page.
    access             text NOT NULL CHECK (access IN ('read', 'manage')),
    -- The API permission scopes every access token of this grant carries.
    scopes             text[] NOT NULL,
    refresh_token_hash bytea NOT NULL UNIQUE,
    created_at         timestamptz NOT NULL DEFAULT now(),
    last_used_at       timestamptz,
    expires_at         timestamptz NOT NULL,
    revoked_at         timestamptz
);
CREATE INDEX oauth_grants_user_active ON oauth_grants(user_id, created_at DESC) WHERE revoked_at IS NULL;

CREATE TABLE oauth_authorization_codes (
    code_hash       bytea PRIMARY KEY,
    client_id       uuid NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
    user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    redirect_uri    text NOT NULL,
    code_challenge  text NOT NULL,
    access          text NOT NULL CHECK (access IN ('read', 'manage')),
    expires_at      timestamptz NOT NULL
);
CREATE INDEX oauth_authorization_codes_expiry ON oauth_authorization_codes(expires_at);

ALTER TABLE api_tokens ADD COLUMN oauth_grant_id uuid REFERENCES oauth_grants(id) ON DELETE CASCADE;
CREATE INDEX api_tokens_oauth_grant ON api_tokens(oauth_grant_id) WHERE oauth_grant_id IS NOT NULL;
