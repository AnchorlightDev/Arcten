ALTER TABLE service_failovers
  ADD COLUMN mode text NOT NULL DEFAULT 'stateless' CHECK (mode IN ('stateless', 'persistent_recovery')),
  ADD COLUMN backup_id uuid REFERENCES service_volume_backups(id) ON DELETE RESTRICT,
  ADD COLUMN restore_operation_id uuid REFERENCES operations(id) ON DELETE SET NULL;

ALTER TABLE service_failovers
  ADD CONSTRAINT service_failovers_persistent_recovery_fields CHECK (
    (mode = 'stateless' AND backup_id IS NULL AND restore_operation_id IS NULL)
    OR (mode = 'persistent_recovery' AND backup_id IS NOT NULL)
  );
