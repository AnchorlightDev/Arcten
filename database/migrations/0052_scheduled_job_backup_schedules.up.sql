ALTER TABLE service_schedule_backups
    ADD COLUMN source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'scheduled'));

CREATE TABLE service_schedule_backup_schedules (
    schedule_id     uuid PRIMARY KEY REFERENCES service_schedules(id) ON DELETE CASCADE,
    enabled         boolean NOT NULL DEFAULT false,
    interval_hours  integer NOT NULL DEFAULT 24 CHECK (interval_hours IN (24, 168)),
    retention_count integer NOT NULL DEFAULT 7 CHECK (retention_count BETWEEN 1 AND 100),
    storage_prefix  text NOT NULL DEFAULT '',
    next_run_at     timestamptz,
    last_error      text,
    updated_by      uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    CHECK (NOT enabled OR next_run_at IS NOT NULL)
);
CREATE INDEX service_schedule_backup_schedules_due ON service_schedule_backup_schedules(next_run_at) WHERE enabled;
