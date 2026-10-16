-- Revocable, expiring API credentials for non-browser clients. Only token
-- hashes are stored; the raw value is returned once at issuance.
CREATE TABLE api_tokens (
    id              uuid PRIMARY KEY,
    user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name            text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
    token_hash      bytea NOT NULL UNIQUE,
    created_at      timestamptz NOT NULL DEFAULT now(),
    last_used_at    timestamptz,
    expires_at      timestamptz NOT NULL,
    revoked_at      timestamptz
);
CREATE INDEX api_tokens_user_active ON api_tokens(user_id, created_at DESC)
    WHERE revoked_at IS NULL;
CREATE INDEX api_tokens_expiry ON api_tokens(expires_at)
    WHERE revoked_at IS NULL;
