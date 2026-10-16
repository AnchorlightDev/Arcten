CREATE TABLE service_volume_backups (
    id                    uuid PRIMARY KEY,
    service_id            uuid NOT NULL REFERENCES services(id) ON DELETE RESTRICT,
    operation_id          uuid NOT NULL REFERENCES operations(id) ON DELETE RESTRICT,
    status                text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'succeeded', 'failed', 'deleting', 'deleted')),
    size_bytes            bigint,
    sha256                text,
    storage_key           text,
    error                 text,
    protected_at          timestamptz,
    protected_by          uuid REFERENCES users(id) ON DELETE SET NULL,
    requested_by          uuid REFERENCES users(id) ON DELETE SET NULL,
    cleanup_operation_id  uuid REFERENCES operations(id) ON DELETE SET NULL,
    created_at            timestamptz NOT NULL DEFAULT now(),
    finished_at           timestamptz,
    deleted_at            timestamptz
);
CREATE INDEX service_volume_backups_service_time ON service_volume_backups(service_id, created_at DESC) WHERE status <> 'deleted';
CREATE INDEX service_volume_backups_offsite ON service_volume_backups(storage_key) WHERE storage_key IS NOT NULL;
CREATE UNIQUE INDEX service_volume_backups_one_running ON service_volume_backups(service_id) WHERE status = 'running';

CREATE TABLE service_volume_restores (
    id                uuid PRIMARY KEY,
    target_service_id uuid NOT NULL REFERENCES services(id) ON DELETE RESTRICT,
    backup_id         uuid NOT NULL REFERENCES service_volume_backups(id) ON DELETE RESTRICT,
    operation_id      uuid NOT NULL REFERENCES operations(id) ON DELETE RESTRICT,
    status            text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'failed')),
    error             text,
    created_at        timestamptz NOT NULL DEFAULT now(),
    finished_at       timestamptz
);
CREATE INDEX service_volume_restores_target_time ON service_volume_restores(target_service_id, created_at DESC);
CREATE UNIQUE INDEX service_volume_restores_one_pending ON service_volume_restores(target_service_id) WHERE status = 'pending';
