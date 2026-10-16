-- Lodestar migration 0015: managed databases (spec §9).
--
-- A managed database is a first-class workload: a database engine run in a
-- container on a node, with a persistent volume, generated credentials (the
-- password is encrypted at rest and injected at dispatch, never stored in the
-- operations table), a reserved port, and the usual lifecycle.

CREATE TABLE managed_databases (
    id                   uuid PRIMARY KEY,
    project_id           uuid NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
    organization_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
    name                 text NOT NULL,
    slug                 text NOT NULL CHECK (slug ~ '^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$'),
    node_id              uuid REFERENCES nodes(id) ON DELETE RESTRICT,
    engine               text NOT NULL CHECK (engine IN ('postgres', 'mysql', 'mariadb', 'redis')),
    version              text NOT NULL,
    image                text NOT NULL,
    db_name              text NOT NULL DEFAULT 'app',
    username             text NOT NULL DEFAULT 'app',
    password_cipher      bytea NOT NULL,
    password_key_version integer NOT NULL,
    port                 integer NOT NULL CHECK (port BETWEEN 1 AND 65535),
    cpu_millis           integer NOT NULL CHECK (cpu_millis > 0),
    memory_bytes         bigint  NOT NULL CHECK (memory_bytes >= 64 * 1024 * 1024),
    desired_state        text NOT NULL DEFAULT 'running' CHECK (desired_state IN ('running', 'stopped')),
    observed_state       text NOT NULL DEFAULT 'unknown',
    observed_at          timestamptz,
    pending_operation_id uuid,
    pending_action       text,
    last_error           text,
    resource_version     bigint NOT NULL DEFAULT 1,
    created_by           uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at           timestamptz NOT NULL DEFAULT now(),
    updated_at           timestamptz NOT NULL DEFAULT now(),
    deleted_at           timestamptz
);
CREATE UNIQUE INDEX managed_databases_slug ON managed_databases(project_id, slug) WHERE deleted_at IS NULL;
CREATE INDEX managed_databases_org ON managed_databases(organization_id) WHERE deleted_at IS NULL;
CREATE INDEX managed_databases_node ON managed_databases(node_id) WHERE deleted_at IS NULL;
