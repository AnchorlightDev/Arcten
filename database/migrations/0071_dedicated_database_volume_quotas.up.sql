ALTER TABLE managed_databases
    ADD COLUMN volume_quota_applied_at timestamptz,
    ADD COLUMN volume_quota_last_error text,
    ADD COLUMN volume_quota_retry_at timestamptz,
    ADD COLUMN volume_quota_operation_id uuid;
