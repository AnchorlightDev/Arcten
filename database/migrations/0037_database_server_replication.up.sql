ALTER TABLE database_servers
    ADD COLUMN replication_role text NOT NULL DEFAULT 'primary'
        CHECK (replication_role IN ('primary', 'standby', 'retired'));

CREATE TABLE database_server_replications (
    id                         uuid PRIMARY KEY,
    primary_server_id          uuid NOT NULL REFERENCES database_servers(id) ON DELETE RESTRICT,
    replica_server_id          uuid NOT NULL UNIQUE REFERENCES database_servers(id) ON DELETE RESTRICT,
    replication_username       text NOT NULL,
    replication_password_cipher bytea NOT NULL,
    replication_key_version    integer NOT NULL,
    slot_name                  text NOT NULL UNIQUE,
    reserved_disk_bytes        bigint NOT NULL CHECK (reserved_disk_bytes > 0),
    status                     text NOT NULL CHECK (status IN ('preparing', 'seeding', 'streaming', 'lagging', 'failed', 'promoting', 'promoted', 'stopped')),
    prepare_operation_id       uuid REFERENCES operations(id) ON DELETE RESTRICT,
    replica_operation_id       uuid REFERENCES operations(id) ON DELETE RESTRICT,
    promote_operation_id       uuid REFERENCES operations(id) ON DELETE RESTRICT,
    lag_bytes                  bigint CHECK (lag_bytes IS NULL OR lag_bytes >= 0),
    last_error                 text,
    created_by                 uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at                 timestamptz NOT NULL DEFAULT now(),
    updated_at                 timestamptz NOT NULL DEFAULT now(),
    CHECK (primary_server_id <> replica_server_id)
);

CREATE UNIQUE INDEX database_server_replications_one_primary
    ON database_server_replications(primary_server_id)
    WHERE status IN ('preparing', 'seeding', 'streaming', 'lagging', 'failed', 'promoting', 'stopped');
