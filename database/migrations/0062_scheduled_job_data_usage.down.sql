ALTER TABLE service_schedules
  DROP CONSTRAINT service_schedules_data_usage_sample_check,
  DROP COLUMN persistent_data_sampled_at,
  DROP COLUMN persistent_data_inode_count,
  DROP COLUMN persistent_data_allocated_bytes,
  DROP COLUMN persistent_data_initialized;
