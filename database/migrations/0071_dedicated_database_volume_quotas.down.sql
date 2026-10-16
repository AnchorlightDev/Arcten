ALTER TABLE managed_databases
    DROP COLUMN volume_quota_operation_id,
    DROP COLUMN volume_quota_retry_at,
    DROP COLUMN volume_quota_last_error,
    DROP COLUMN volume_quota_applied_at;
