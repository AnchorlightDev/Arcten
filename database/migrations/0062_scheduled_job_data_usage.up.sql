ALTER TABLE service_schedules
  ADD COLUMN persistent_data_initialized boolean NOT NULL DEFAULT false,
  ADD COLUMN persistent_data_allocated_bytes bigint,
  ADD COLUMN persistent_data_inode_count bigint,
  ADD COLUMN persistent_data_sampled_at timestamptz,
  ADD CONSTRAINT service_schedules_data_usage_sample_check CHECK (
    (persistent_data_sampled_at IS NULL AND persistent_data_allocated_bytes IS NULL AND persistent_data_inode_count IS NULL AND NOT persistent_data_initialized)
    OR (persistent_data_sampled_at IS NOT NULL AND persistent_data_allocated_bytes IS NOT NULL AND persistent_data_allocated_bytes >= 0
        AND persistent_data_inode_count IS NOT NULL AND persistent_data_inode_count >= 0)
  );
