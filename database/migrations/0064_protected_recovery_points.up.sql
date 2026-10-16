ALTER TABLE database_backups
    ADD COLUMN protected_at timestamptz,
    ADD COLUMN protected_by uuid REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE minecraft_backups
    ADD COLUMN protected_at timestamptz,
    ADD COLUMN protected_by uuid REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE service_schedule_backups
    ADD COLUMN protected_at timestamptz,
    ADD COLUMN protected_by uuid REFERENCES users(id) ON DELETE SET NULL;

CREATE INDEX database_backups_protected ON database_backups(database_id, created_at DESC) WHERE protected_at IS NOT NULL;
CREATE INDEX minecraft_backups_protected ON minecraft_backups(server_id, created_at DESC) WHERE protected_at IS NOT NULL;
CREATE INDEX service_schedule_backups_protected ON service_schedule_backups(schedule_id, created_at DESC) WHERE protected_at IS NOT NULL;
