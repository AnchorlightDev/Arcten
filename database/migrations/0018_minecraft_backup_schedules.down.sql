DROP INDEX IF EXISTS minecraft_backup_schedules_due;
DROP TABLE IF EXISTS minecraft_backup_schedules;

UPDATE minecraft_backups SET kind = 'manual' WHERE kind = 'scheduled';
UPDATE minecraft_backups SET status = 'succeeded', cleanup_operation_id = NULL WHERE status = 'deleting';
ALTER TABLE minecraft_backups
    DROP COLUMN IF EXISTS cleanup_operation_id,
    DROP COLUMN IF EXISTS cleanup_attempted_at;
ALTER TABLE minecraft_backups DROP CONSTRAINT IF EXISTS minecraft_backups_kind_check;
ALTER TABLE minecraft_backups ADD CONSTRAINT minecraft_backups_kind_check
    CHECK (kind IN ('manual', 'pre_restore'));
ALTER TABLE minecraft_backups DROP CONSTRAINT IF EXISTS minecraft_backups_status_check;
ALTER TABLE minecraft_backups ADD CONSTRAINT minecraft_backups_status_check
    CHECK (status IN ('pending', 'running', 'succeeded', 'failed', 'deleted'));
