CREATE TABLE database_backups (
    id             uuid PRIMARY KEY,
    database_id    uuid NOT NULL REFERENCES managed_databases(id) ON DELETE RESTRICT,
    operation_id   uuid NOT NULL REFERENCES operations(id) ON DELETE RESTRICT,
    status         text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'succeeded', 'failed', 'deleting', 'deleted')),
    size_bytes     bigint,
    sha256         text,
    storage_key    text,
    error          text,
    requested_by   uuid REFERENCES users(id) ON DELETE SET NULL,
    cleanup_operation_id uuid REFERENCES operations(id) ON DELETE SET NULL,
    created_at     timestamptz NOT NULL DEFAULT now(),
    finished_at    timestamptz,
    deleted_at     timestamptz
);
CREATE INDEX database_backups_instance_time ON database_backups(database_id, created_at DESC) WHERE status <> 'deleted';
CREATE INDEX database_backups_offsite ON database_backups(storage_key) WHERE storage_key IS NOT NULL;
CREATE UNIQUE INDEX database_backups_one_running ON database_backups(database_id) WHERE status = 'running';

CREATE TABLE database_restores (
    id            uuid PRIMARY KEY,
    database_id   uuid NOT NULL REFERENCES managed_databases(id) ON DELETE RESTRICT,
    backup_id     uuid NOT NULL REFERENCES database_backups(id) ON DELETE RESTRICT,
    operation_id  uuid NOT NULL REFERENCES operations(id) ON DELETE RESTRICT,
    status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'failed')),
    error         text,
    created_at    timestamptz NOT NULL DEFAULT now(),
    finished_at   timestamptz
);
CREATE INDEX database_restores_instance_time ON database_restores(database_id, created_at DESC);
CREATE UNIQUE INDEX database_restores_one_pending ON database_restores(database_id) WHERE status = 'pending';

CREATE TABLE database_backup_schedules (
    database_id     uuid PRIMARY KEY REFERENCES managed_databases(id) ON DELETE RESTRICT,
    enabled         boolean NOT NULL DEFAULT false,
    interval_hours  integer NOT NULL DEFAULT 24 CHECK (interval_hours IN (24, 168)),
    retention_count integer NOT NULL DEFAULT 7 CHECK (retention_count BETWEEN 1 AND 100),
    next_run_at     timestamptz,
    updated_by      uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now()
);
