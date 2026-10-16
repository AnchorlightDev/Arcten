ALTER TABLE service_schedules
  ADD COLUMN persistent_data_limit_bytes bigint,
  ADD COLUMN persistent_data_limit_inodes integer,
  ADD CONSTRAINT service_schedules_persistent_data_quota_check CHECK (
    (persistent_data_limit_bytes IS NULL AND persistent_data_limit_inodes IS NULL)
    OR (persistent_mount_path IS NOT NULL AND persistent_data_limit_bytes BETWEEN 67108864 AND 1099511627776
        AND persistent_data_limit_inodes BETWEEN 1000 AND 10000000)
  );
