-- Shared database server pools. Existing one-container-per-database installs
-- are represented as dedicated servers without moving their data.
CREATE TABLE database_servers (
    id                    uuid PRIMARY KEY,
    node_id               uuid NOT NULL REFERENCES nodes(id) ON DELETE RESTRICT,
    engine                text NOT NULL CHECK (engine IN ('postgres', 'mysql', 'mariadb', 'redis')),
    version               text NOT NULL,
    image                 text NOT NULL,
    mode                  text NOT NULL CHECK (mode IN ('shared', 'dedicated')),
    port                  integer NOT NULL CHECK (port BETWEEN 1 AND 65535),
    cpu_millis            integer NOT NULL CHECK (cpu_millis > 0),
    memory_bytes          bigint NOT NULL CHECK (memory_bytes >= 64 * 1024 * 1024),
    admin_username        text,
    admin_password_cipher bytea,
    admin_key_version     integer,
    observed_state        text NOT NULL DEFAULT 'provisioning',
    created_at            timestamptz NOT NULL DEFAULT now(),
    updated_at            timestamptz NOT NULL DEFAULT now(),
    deleted_at            timestamptz,
    CHECK ((mode = 'dedicated') OR (admin_username IS NOT NULL AND admin_password_cipher IS NOT NULL AND admin_key_version IS NOT NULL))
);
CREATE UNIQUE INDEX database_servers_shared_pool ON database_servers(node_id, engine)
    WHERE mode = 'shared' AND deleted_at IS NULL;
CREATE INDEX database_servers_node ON database_servers(node_id) WHERE deleted_at IS NULL;

ALTER TABLE managed_databases ADD COLUMN server_id uuid REFERENCES database_servers(id) ON DELETE RESTRICT;

-- Keep existing container and volume IDs stable. Legacy dedicated servers use
-- the database ID, so no workload data or connection details are changed.
INSERT INTO database_servers (id, node_id, engine, version, image, mode, port, cpu_millis, memory_bytes, observed_state)
SELECT id, node_id, engine, version, image, 'dedicated', port, cpu_millis, memory_bytes, observed_state
FROM managed_databases WHERE node_id IS NOT NULL;
UPDATE managed_databases SET server_id = id WHERE node_id IS NOT NULL;

CREATE INDEX managed_databases_server ON managed_databases(server_id) WHERE deleted_at IS NULL;
