-- Scheduled Minecraft backups currently remain on their source node. Schedules
-- default to disabled; retention only prunes scheduled backups, never manual ones.
ALTER TABLE minecraft_backups DROP CONSTRAINT minecraft_backups_kind_check;
ALTER TABLE minecraft_backups ADD CONSTRAINT minecraft_backups_kind_check
    CHECK (kind IN ('manual', 'pre_restore', 'scheduled'));

ALTER TABLE minecraft_backups DROP CONSTRAINT minecraft_backups_status_check;
ALTER TABLE minecraft_backups ADD CONSTRAINT minecraft_backups_status_check
    CHECK (status IN ('pending', 'running', 'succeeded', 'failed', 'deleting', 'deleted'));

ALTER TABLE minecraft_backups
    ADD COLUMN cleanup_operation_id uuid REFERENCES operations(id) ON DELETE SET NULL,
    ADD COLUMN cleanup_attempted_at timestamptz;

CREATE TABLE minecraft_backup_schedules (
    server_id       uuid PRIMARY KEY REFERENCES minecraft_servers(id) ON DELETE CASCADE,
    enabled         boolean NOT NULL DEFAULT false,
    interval_hours  integer NOT NULL DEFAULT 24 CHECK (interval_hours IN (24, 168)),
    retention_count integer NOT NULL DEFAULT 7 CHECK (retention_count BETWEEN 1 AND 100),
    next_run_at     timestamptz,
    updated_by      uuid REFERENCES users(id) ON DELETE SET NULL,
    updated_at      timestamptz NOT NULL DEFAULT now(),
    CHECK (enabled = (next_run_at IS NOT NULL))
);

CREATE INDEX minecraft_backup_schedules_due ON minecraft_backup_schedules(next_run_at)
    WHERE enabled;
