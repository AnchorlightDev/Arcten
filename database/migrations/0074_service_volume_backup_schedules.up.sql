ALTER TABLE service_volume_backups
    ADD COLUMN source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'scheduled'));

CREATE TABLE service_volume_backup_schedules (
    service_id      uuid PRIMARY KEY REFERENCES services(id) ON DELETE RESTRICT,
    enabled         boolean NOT NULL DEFAULT false,
    interval_hours  integer NOT NULL DEFAULT 24 CHECK (interval_hours IN (24, 168)),
    retention_count integer NOT NULL DEFAULT 7 CHECK (retention_count BETWEEN 1 AND 100),
    storage_prefix  text NOT NULL DEFAULT '',
    next_run_at     timestamptz,
    last_error      text,
    updated_by      uuid REFERENCES users(id) ON DELETE SET NULL,
    updated_at      timestamptz NOT NULL DEFAULT now(),
    CHECK ((enabled AND next_run_at IS NOT NULL) OR (NOT enabled AND next_run_at IS NULL))
);

CREATE INDEX service_volume_backup_schedules_due ON service_volume_backup_schedules(next_run_at) WHERE enabled;
