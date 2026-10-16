-- Keep api_tokens: the table predates migration 0026 and contains legacy
-- credentials. Only remove the indexes added by the upgrade.
DROP INDEX IF EXISTS api_tokens_user_active;
DROP INDEX IF EXISTS api_tokens_expiry;
ALTER TABLE api_tokens ALTER COLUMN expires_at DROP NOT NULL;
