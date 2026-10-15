-- Lodestar migration 0003: services, immutable revisions, deployments, logs,
-- environment variables, domains, git sources and the GitHub App integration.

-- One row per GitHub App installation (an org/user that installed our App).
CREATE TABLE github_installations (
    id                  bigint PRIMARY KEY,            -- GitHub's installation id
    organization_id     uuid REFERENCES organizations(id) ON DELETE SET NULL,
    account_login       text NOT NULL,
    account_type        text NOT NULL,
    repository_selection text NOT NULL DEFAULT 'selected',
    suspended_at        timestamptz,
    created_at          timestamptz NOT NULL DEFAULT now(),
    updated_at          timestamptz NOT NULL DEFAULT now()
);

-- Webhook deliveries we've processed (replay protection + debugging).
CREATE TABLE github_webhook_deliveries (
    delivery_id     text PRIMARY KEY,
    event           text NOT NULL,
    received_at     timestamptz NOT NULL DEFAULT now(),
    outcome         text NOT NULL,
    detail          text
);
CREATE INDEX github_webhook_deliveries_time ON github_webhook_deliveries(received_at);

CREATE TABLE services (
    id                  uuid PRIMARY KEY,
    project_id          uuid NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
    organization_id     uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
    kind                text NOT NULL CHECK (kind IN ('web_application', 'static_site', 'background_worker', 'scheduled_job',
                                                     'managed_database', 'minecraft_server', 'minecraft_proxy')),
    name                text NOT NULL,
    slug                text NOT NULL CHECK (slug ~ '^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$'),
    -- Desired state, owned by users/API. Observed state comes from agents.
    desired_state       text NOT NULL DEFAULT 'running' CHECK (desired_state IN ('running', 'stopped')),
    observed_state      text NOT NULL DEFAULT 'unknown'
                        CHECK (observed_state IN ('unknown', 'starting', 'running', 'stopping', 'stopped', 'unhealthy', 'failed')),
    observed_at         timestamptz,
    node_id             uuid REFERENCES nodes(id) ON DELETE RESTRICT,
    -- Placement constraints/preferences.
    placement_node_id   uuid REFERENCES nodes(id) ON DELETE SET NULL,
    -- Source
    source_type         text NOT NULL CHECK (source_type IN ('github', 'git', 'image')),
    repo_url            text,
    repo_full_name      text,        -- owner/name for GitHub sources
    github_installation_id bigint REFERENCES github_installations(id) ON DELETE SET NULL,
    branch              text,
    dockerfile_path     text NOT NULL DEFAULT 'Dockerfile',
    build_context       text NOT NULL DEFAULT '.',
    image_ref           text,        -- for source_type = 'image'
    auto_deploy         boolean NOT NULL DEFAULT true,
    -- Runtime
    port                integer CHECK (port BETWEEN 1 AND 65535),
    start_command       text,
    cpu_millis          integer NOT NULL DEFAULT 500 CHECK (cpu_millis BETWEEN 50 AND 64000),
    memory_bytes        bigint  NOT NULL DEFAULT 536870912 CHECK (memory_bytes >= 33554432),
    health_path         text NOT NULL DEFAULT '/',
    health_timeout_s    integer NOT NULL DEFAULT 60 CHECK (health_timeout_s BETWEEN 5 AND 900),
    internal_only       boolean NOT NULL DEFAULT false,
    current_revision_id uuid,        -- FK added below (circular)
    resource_version    bigint NOT NULL DEFAULT 1,
    created_by          uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at          timestamptz NOT NULL DEFAULT now(),
    updated_at          timestamptz NOT NULL DEFAULT now(),
    deleted_at          timestamptz
);
CREATE UNIQUE INDEX services_slug_per_project ON services(project_id, slug) WHERE deleted_at IS NULL;
CREATE INDEX services_org ON services(organization_id) WHERE deleted_at IS NULL;
CREATE INDEX services_node ON services(node_id) WHERE deleted_at IS NULL;
CREATE INDEX services_repo ON services(repo_full_name, branch) WHERE deleted_at IS NULL;

-- Immutable, reproducible snapshot of what runs: image digest + config.
CREATE TABLE service_revisions (
    id              uuid PRIMARY KEY,
    service_id      uuid NOT NULL REFERENCES services(id) ON DELETE CASCADE,
    number          integer NOT NULL,
    image_ref       text NOT NULL,       -- local tag used on the node
    image_digest    text NOT NULL,       -- sha256:… content address
    commit_sha      text,
    commit_message  text,
    commit_author   text,
    config          jsonb NOT NULL,      -- port, resources, health, command, env *keys* (never values)
    -- Encrypted snapshot of the runtime env this revision first ran with, so rollbacks are exact.
    env_cipher      bytea,
    env_key_version integer,
    created_at      timestamptz NOT NULL DEFAULT now(),
    UNIQUE (service_id, number)
);
ALTER TABLE services ADD CONSTRAINT services_current_revision_fk
    FOREIGN KEY (current_revision_id) REFERENCES service_revisions(id) ON DELETE SET NULL;

CREATE TABLE deployments (
    id              uuid PRIMARY KEY,
    service_id      uuid NOT NULL REFERENCES services(id) ON DELETE CASCADE,
    number          integer NOT NULL,
    trigger         text NOT NULL CHECK (trigger IN ('manual', 'push', 'redeploy', 'rollback', 'config')),
    -- For rebuilds: what to build. For redeploy/rollback: which revision to run.
    commit_sha      text,
    commit_message  text,
    commit_author   text,
    from_revision_id uuid REFERENCES service_revisions(id) ON DELETE SET NULL,
    revision_id     uuid REFERENCES service_revisions(id) ON DELETE SET NULL,
    node_id         uuid REFERENCES nodes(id) ON DELETE SET NULL,
    status          text NOT NULL DEFAULT 'queued'
                    CHECK (status IN ('queued', 'building', 'deploying', 'succeeded', 'failed', 'cancelled', 'superseded')),
    stage           text,                -- current human-readable stage
    build_operation_id  uuid REFERENCES operations(id) ON DELETE SET NULL,
    deploy_operation_id uuid REFERENCES operations(id) ON DELETE SET NULL,
    error           text,
    previous_kept   boolean,             -- on failure: was the previous healthy revision left serving?
    requested_by    uuid REFERENCES users(id) ON DELETE SET NULL,
    cancel_requested boolean NOT NULL DEFAULT false,
    created_at      timestamptz NOT NULL DEFAULT now(),
    started_at      timestamptz,
    finished_at     timestamptz,
    UNIQUE (service_id, number)
);
CREATE INDEX deployments_service_time ON deployments(service_id, created_at DESC);
-- At most one deployment in progress per service: concurrent deploys are impossible.
CREATE UNIQUE INDEX deployments_one_active ON deployments(service_id) WHERE status IN ('building', 'deploying');

-- Output streamed by agents for an operation (build, deploy, log tail). Bounded per operation.
CREATE TABLE operation_logs (
    operation_id    uuid NOT NULL REFERENCES operations(id) ON DELETE CASCADE,
    seq             integer NOT NULL,
    at              timestamptz NOT NULL DEFAULT now(),
    stream          text NOT NULL DEFAULT 'stdout',
    line            text NOT NULL,
    PRIMARY KEY (operation_id, seq)
);

-- Environment variables. Values are encrypted at rest (AES-256-GCM, master key).
CREATE TABLE service_env_vars (
    service_id      uuid NOT NULL REFERENCES services(id) ON DELETE CASCADE,
    key             text NOT NULL CHECK (key ~ '^[A-Za-z_][A-Za-z0-9_]{0,127}$'),
    value_cipher    bytea NOT NULL,
    key_version     integer NOT NULL,
    is_secret       boolean NOT NULL DEFAULT true,
    build_time      boolean NOT NULL DEFAULT false,  -- passed as --build-arg (never for secrets)
    updated_by      uuid REFERENCES users(id) ON DELETE SET NULL,
    updated_at      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (service_id, key),
    CHECK (NOT (is_secret AND build_time))
);

CREATE TABLE domains (
    id              uuid PRIMARY KEY,
    service_id      uuid NOT NULL REFERENCES services(id) ON DELETE CASCADE,
    hostname        text NOT NULL CHECK (hostname ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$'),
    https           boolean NOT NULL DEFAULT true,
    redirect_to     text,                -- another hostname on the same service to 301 to
    dns_status      text NOT NULL DEFAULT 'pending' CHECK (dns_status IN ('pending', 'verified', 'mismatch')),
    dns_checked_at  timestamptz,
    dns_detail      text,
    created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX domains_hostname ON domains(hostname);

-- Edge proxy defaults (per installation; nodes run one Traefik each).
INSERT INTO platform_settings (key, value) VALUES
  ('edge', '{"image": "traefik:v3.3", "httpPort": 80, "httpsPort": 443, "acmeEmail": null, "acmeStaging": false}')
ON CONFLICT (key) DO NOTHING;
