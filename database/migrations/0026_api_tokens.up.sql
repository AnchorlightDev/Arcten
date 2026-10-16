-- The base identity migration contains an earlier api_tokens table. Upgrade
-- that table in place for revocable, expiring CLI credentials rather than
-- trying to create a duplicate relation. Keep old rows but expire legacy
-- non-expiring credentials after the standard 90-day token lifetime.
ALTER TABLE api_tokens ALTER COLUMN organization_id DROP NOT NULL;

UPDATE api_tokens
SET expires_at = created_at + interval '90 days'
WHERE expires_at IS NULL;

ALTER TABLE api_tokens ALTER COLUMN expires_at SET NOT NULL;

CREATE INDEX IF NOT EXISTS api_tokens_user_active ON api_tokens(user_id, created_at DESC)
    WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS api_tokens_expiry ON api_tokens(expires_at)
    WHERE revoked_at IS NULL;
