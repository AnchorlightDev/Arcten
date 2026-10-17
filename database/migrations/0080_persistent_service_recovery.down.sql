ALTER TABLE service_failovers
  DROP CONSTRAINT IF EXISTS service_failovers_persistent_recovery_fields,
  DROP COLUMN IF EXISTS restore_operation_id,
  DROP COLUMN IF EXISTS backup_id,
  DROP COLUMN IF EXISTS mode;
