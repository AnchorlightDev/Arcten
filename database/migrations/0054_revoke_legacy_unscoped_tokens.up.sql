-- Earlier releases treated tokens with no explicit scopes as unrestricted.
-- Revoke them on upgrade without deleting token or audit-related records.
UPDATE api_tokens
SET revoked_at = now()
WHERE revoked_at IS NULL
  AND cardinality(scopes) = 0;
