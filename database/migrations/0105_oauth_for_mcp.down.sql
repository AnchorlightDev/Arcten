-- Access tokens that came from an OAuth grant can't outlive it.
DELETE FROM api_tokens WHERE oauth_grant_id IS NOT NULL;
DROP INDEX IF EXISTS api_tokens_oauth_grant;
ALTER TABLE api_tokens DROP COLUMN IF EXISTS oauth_grant_id;
DROP TABLE IF EXISTS oauth_authorization_codes, oauth_grants, oauth_clients;
