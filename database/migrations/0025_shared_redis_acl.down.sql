DROP INDEX managed_databases_redis_acl_due;

ALTER TABLE managed_databases
    DROP COLUMN shared_redis_acl_retry_at,
    DROP COLUMN shared_redis_acl_version;
