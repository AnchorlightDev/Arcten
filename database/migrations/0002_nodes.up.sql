-- Lodestar migration 0002: nodes, agent enrollment and certificates, operations,
-- scheduling reservations and encrypted platform secrets.

-- Encrypted platform secrets (e.g. the internal CA private key). Ciphertext is
-- AES-256-GCM under a master key that is NOT stored in this database.
CREATE TABLE platform_secrets (
    key             text PRIMARY KEY,
    ciphertext      bytea NOT NULL,
    key_version     integer NOT NULL,
    created_at      timestamptz NOT NULL DEFAULT now(),
    rotated_at      timestamptz
);

CREATE TABLE nodes (
    id                  uuid PRIMARY KEY,
    name                text NOT NULL CHECK (name ~ '^[a-z0-9]([a-z0-9-]{0,46}[a-z0-9])?$'),
    labels              text[] NOT NULL DEFAULT '{}',
    -- Placement preferences, not hard restrictions.
    roles               text[] NOT NULL DEFAULT '{}'
                        CHECK (roles <@ ARRAY['general','web','minecraft','proxy','database','build']::text[]),
    public_ip           inet,
    -- Connection is observed; maintenance/drain are operator intent.
    connection_state    text NOT NULL DEFAULT 'never_connected'
                        CHECK (connection_state IN ('never_connected', 'connected', 'disconnected')),
    maintenance         boolean NOT NULL DEFAULT false,
    draining            boolean NOT NULL DEFAULT false,
    -- Capacity held back for the OS, Docker and the agent itself.
    system_reserved_cpu_millis    integer NOT NULL DEFAULT 500 CHECK (system_reserved_cpu_millis >= 0),
    system_reserved_memory_bytes  bigint  NOT NULL DEFAULT 1073741824 CHECK (system_reserved_memory_bytes >= 0),
    -- 1.0 = no overcommit. Raising it is an explicit administrator decision.
    cpu_overcommit_ratio     numeric(4,2) NOT NULL DEFAULT 1.0 CHECK (cpu_overcommit_ratio BETWEEN 1.0 AND 8.0),
    memory_overcommit_ratio  numeric(4,2) NOT NULL DEFAULT 1.0 CHECK (memory_overcommit_ratio BETWEEN 1.0 AND 2.0),
    agent_version       text,
    facts               jsonb,       -- hostname, os, cpu, memory, disk, docker version, IPs
    last_metrics        jsonb,       -- latest heartbeat sample
    observed_containers jsonb,       -- latest container snapshot from the agent
    last_heartbeat_at   timestamptz,
    connected_at        timestamptz,
    disconnected_at     timestamptz,
    resource_version    bigint NOT NULL DEFAULT 1,
    created_by          uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at          timestamptz NOT NULL DEFAULT now(),
    updated_at          timestamptz NOT NULL DEFAULT now(),
    removed_at          timestamptz
);
CREATE UNIQUE INDEX nodes_name_active ON nodes(name) WHERE removed_at IS NULL;

CREATE TABLE node_enrollment_tokens (
    id              uuid PRIMARY KEY,
    token_hash      bytea NOT NULL UNIQUE,
    node_name       text NOT NULL,
    labels          text[] NOT NULL DEFAULT '{}',
    roles           text[] NOT NULL DEFAULT '{}',
    public_ip       inet,
    created_by      uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at      timestamptz NOT NULL DEFAULT now(),
    expires_at      timestamptz NOT NULL,
    used_at         timestamptz,
    revoked_at      timestamptz,
    node_id         uuid REFERENCES nodes(id) ON DELETE SET NULL
);

CREATE TABLE node_certificates (
    id                  uuid PRIMARY KEY,
    node_id             uuid NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    serial              text NOT NULL UNIQUE,
    fingerprint_sha256  text NOT NULL UNIQUE,
    not_before          timestamptz NOT NULL,
    not_after           timestamptz NOT NULL,
    issued_reason       text NOT NULL CHECK (issued_reason IN ('enrollment', 'rotation')),
    created_at          timestamptz NOT NULL DEFAULT now(),
    revoked_at          timestamptz,
    revoke_reason       text
);
CREATE INDEX node_certificates_node ON node_certificates(node_id);

-- Bounded time series of node samples (worker prunes beyond retention).
CREATE TABLE node_metrics (
    node_id             uuid NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    sampled_at          timestamptz NOT NULL,
    cpu_percent         real NOT NULL,
    memory_used_bytes   bigint NOT NULL,
    disk_free_bytes     bigint NOT NULL,
    net_rx_bytes        bigint NOT NULL,
    net_tx_bytes        bigint NOT NULL,
    load1               real NOT NULL,
    PRIMARY KEY (node_id, sampled_at)
);

-- Durable record of every operation sent to an agent.
CREATE TABLE operations (
    id              uuid PRIMARY KEY,
    node_id         uuid NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    kind            text NOT NULL,
    params          jsonb NOT NULL DEFAULT '{}'::jsonb,
    -- Prevents duplicate submissions of the same request.
    idempotency_key text UNIQUE,
    status          text NOT NULL DEFAULT 'queued'
                    CHECK (status IN ('queued', 'dispatched', 'succeeded', 'failed', 'timed_out', 'cancelled')),
    attempts        integer NOT NULL DEFAULT 0,
    requested_by    uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at      timestamptz NOT NULL DEFAULT now(),
    dispatched_at   timestamptz,
    finished_at     timestamptz,
    deadline_at     timestamptz NOT NULL,
    result          jsonb,
    error           text
);
CREATE INDEX operations_node_time ON operations(node_id, created_at DESC);
CREATE INDEX operations_pending ON operations(node_id) WHERE status IN ('queued', 'dispatched');

-- Capacity reserved on a node by a workload (services arrive in Milestone 2).
CREATE TABLE resource_reservations (
    id              uuid PRIMARY KEY,
    node_id         uuid NOT NULL REFERENCES nodes(id) ON DELETE RESTRICT,
    owner_type      text NOT NULL,
    owner_id        uuid NOT NULL,
    cpu_millis      integer NOT NULL CHECK (cpu_millis >= 0),
    memory_bytes    bigint  NOT NULL CHECK (memory_bytes >= 0),
    disk_bytes      bigint  NOT NULL DEFAULT 0 CHECK (disk_bytes >= 0),
    created_at      timestamptz NOT NULL DEFAULT now(),
    UNIQUE (owner_type, owner_id)
);
CREATE INDEX resource_reservations_node ON resource_reservations(node_id);

-- TCP and UDP are allocated independently.
CREATE TABLE port_allocations (
    id              uuid PRIMARY KEY,
    node_id         uuid NOT NULL REFERENCES nodes(id) ON DELETE RESTRICT,
    ip              inet NOT NULL DEFAULT '0.0.0.0',
    port            integer NOT NULL CHECK (port BETWEEN 1 AND 65535),
    protocol        text NOT NULL CHECK (protocol IN ('tcp', 'udp')),
    owner_type      text NOT NULL,
    owner_id        uuid NOT NULL,
    created_at      timestamptz NOT NULL DEFAULT now(),
    UNIQUE (node_id, ip, port, protocol)
);
