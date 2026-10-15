-- Milestone 3: Minecraft servers.
CREATE TABLE minecraft_servers (
    id                  uuid PRIMARY KEY,
    project_id          uuid NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
    organization_id     uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
    name                text NOT NULL,
    slug                text NOT NULL,
    node_id             uuid REFERENCES nodes(id) ON DELETE RESTRICT,
    -- Software: where the server jar comes from. 'custom' = an operator-supplied URL + SHA-256.
    software            text NOT NULL CHECK (software IN ('paper', 'purpur', 'vanilla', 'custom')),
    mc_version          text NOT NULL,
    build               text,
    jar_url             text NOT NULL,
    jar_checksum        text NOT NULL,            -- "<algo>:<hex>", algo in sha256|sha1|md5 (whatever the upstream publishes)
    java_version        integer NOT NULL CHECK (java_version IN (8, 11, 17, 21, 25)),
    memory_bytes        bigint NOT NULL CHECK (memory_bytes >= 512 * 1024 * 1024),
    cpu_millis          integer NOT NULL CHECK (cpu_millis > 0),
    disk_bytes          bigint NOT NULL DEFAULT 0 CHECK (disk_bytes >= 0),
    port                integer NOT NULL CHECK (port BETWEEN 1024 AND 65535),
    jvm_preset          text NOT NULL DEFAULT 'aikar' CHECK (jvm_preset IN ('aikar', 'none')),
    jvm_extra_args      text NOT NULL DEFAULT '',
    properties          jsonb NOT NULL DEFAULT '{}',   -- server.properties overrides managed by Lodestar
    eula_accepted_at    timestamptz NOT NULL,
    eula_accepted_by    uuid NOT NULL REFERENCES users(id),
    desired_state       text NOT NULL DEFAULT 'running' CHECK (desired_state IN ('running', 'stopped')),
    -- Observed: provisioning | starting | running | stopping | stopped | crashed | failed | unknown
    observed_state      text NOT NULL DEFAULT 'provisioning',
    observed_at         timestamptz,
    last_error          text,
    players_online      integer,
    players_max         integer,
    reported_version    text,
    started_at          timestamptz,
    config_changed_at   timestamptz,       -- settings changed since the container was last (re)created
    applied_at          timestamptz,       -- when the container was last created from settings
    pending_operation_id uuid REFERENCES operations(id) ON DELETE SET NULL,  -- lifecycle op in flight (worker reconciles)
    pending_action      text,
    resource_version    bigint NOT NULL DEFAULT 1,
    created_by          uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at          timestamptz NOT NULL DEFAULT now(),
    updated_at          timestamptz NOT NULL DEFAULT now(),
    deleted_at          timestamptz
);
CREATE UNIQUE INDEX minecraft_servers_slug ON minecraft_servers(project_id, slug) WHERE deleted_at IS NULL;
CREATE INDEX minecraft_servers_org ON minecraft_servers(organization_id) WHERE deleted_at IS NULL;
CREATE INDEX minecraft_servers_node ON minecraft_servers(node_id) WHERE deleted_at IS NULL;

-- Console output, streamed from the node. A ring of recent lines per server (pruned by the worker).
CREATE TABLE minecraft_console_lines (
    server_id           uuid NOT NULL REFERENCES minecraft_servers(id) ON DELETE CASCADE,
    seq                 bigint NOT NULL,
    at                  timestamptz NOT NULL,
    stream              text NOT NULL,      -- stdout | stderr | input | system
    line                text NOT NULL,
    PRIMARY KEY (server_id, seq)
);

CREATE TABLE minecraft_backups (
    id                  uuid PRIMARY KEY,
    server_id           uuid NOT NULL REFERENCES minecraft_servers(id) ON DELETE CASCADE,
    kind                text NOT NULL DEFAULT 'manual' CHECK (kind IN ('manual', 'pre_restore')),
    status              text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'succeeded', 'failed', 'deleted')),
    note                text,
    size_bytes          bigint,
    sha256              text,
    operation_id        uuid REFERENCES operations(id) ON DELETE SET NULL,
    error               text,
    requested_by        uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at          timestamptz NOT NULL DEFAULT now(),
    finished_at         timestamptz
);
CREATE INDEX minecraft_backups_server ON minecraft_backups(server_id, created_at DESC);

CREATE TABLE minecraft_restores (
    id                  uuid PRIMARY KEY,
    server_id           uuid NOT NULL REFERENCES minecraft_servers(id) ON DELETE CASCADE,
    backup_id           uuid NOT NULL REFERENCES minecraft_backups(id) ON DELETE CASCADE,
    status              text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'failed')),
    operation_id        uuid REFERENCES operations(id) ON DELETE SET NULL,
    error               text,
    requested_by        uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at          timestamptz NOT NULL DEFAULT now(),
    finished_at         timestamptz
);

CREATE TABLE minecraft_metrics (
    server_id           uuid NOT NULL REFERENCES minecraft_servers(id) ON DELETE CASCADE,
    sampled_at          timestamptz NOT NULL,
    players_online      integer,
    cpu_percent         double precision,
    memory_used_bytes   bigint,
    PRIMARY KEY (server_id, sampled_at)
);

-- Java runtime images per major version. Operators can point these at a private registry.
INSERT INTO platform_settings (key, value) VALUES
  ('minecraft', '{"javaImages":{"8":"eclipse-temurin:8-jre","11":"eclipse-temurin:11-jre","17":"eclipse-temurin:17-jre","21":"eclipse-temurin:21-jre","25":"eclipse-temurin:25-jre"},"portRangeStart":25565,"portRangeEnd":25665}')
ON CONFLICT (key) DO NOTHING;
