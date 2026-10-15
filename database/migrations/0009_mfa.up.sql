-- Lodestar migration 0009: MFA recovery codes.
-- The mfa_credentials table (TOTP secret, confirmed_at) already exists from 0001.

CREATE TABLE mfa_recovery_codes (
    id          uuid PRIMARY KEY,
    user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    -- SHA-256 of the one-time code; the plaintext is shown once at generation.
    code_hash   bytea NOT NULL UNIQUE,
    used_at     timestamptz,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX mfa_recovery_codes_user ON mfa_recovery_codes(user_id) WHERE used_at IS NULL;
