-- Track which shared Redis instances have been reconciled to the tenant-safe
-- ACL policy. Existing shared Redis users are repaired by the worker; no key
-- data or credentials are changed by this migration.
ALTER TABLE managed_databases
    ADD COLUMN shared_redis_acl_version integer NOT NULL DEFAULT 0,
    ADD COLUMN shared_redis_acl_retry_at timestamptz NOT NULL DEFAULT now();

UPDATE managed_databases d
SET shared_redis_acl_retry_at = now()
FROM database_servers s
WHERE d.server_id = s.id AND d.engine = 'redis' AND s.engine = 'redis' AND s.mode = 'shared' AND d.deleted_at IS NULL;

CREATE INDEX managed_databases_redis_acl_due ON managed_databases(shared_redis_acl_retry_at, id)
    WHERE engine = 'redis' AND shared_redis_acl_version < 1 AND deleted_at IS NULL;
