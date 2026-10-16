ALTER TABLE service_schedules
  DROP CONSTRAINT service_schedules_persistent_data_quota_check,
  DROP COLUMN persistent_data_limit_bytes,
  DROP COLUMN persistent_data_limit_inodes;
