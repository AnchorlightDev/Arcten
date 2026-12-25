-- Hosting provider connections: an external provider account linked to an organisation.
CREATE TABLE hosting_provider_connections (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    provider_type text NOT NULL CHECK (provider_type IN ('shockbyte')),
    display_name text NOT NULL CHECK (length(trim(display_name)) >= 1 AND length(display_name) <= 120),
    status text NOT NULL DEFAULT 'pending' CHECK (status IN (
        'pending', 'connected', 'degraded', 'authentication_required',
        'disconnected', 'disabled'
    )),
    authentication_type text NOT NULL DEFAULT 'oauth' CHECK (authentication_type IN ('oauth', 'api_key', 'connector')),
    credential_reference text,
    connector_id uuid,
    external_account_id text,
    external_account_name text,
    capabilities jsonb NOT NULL DEFAULT '{}',
    last_authenticated_at timestamptz,
    last_successful_sync_at timestamptz,
    last_attempted_sync_at timestamptz,
    last_error_code text,
    last_error_message text,
    created_by uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    disconnected_at timestamptz,
    UNIQUE (organization_id, provider_type, external_account_id)
);
CREATE INDEX hosting_provider_connections_org ON hosting_provider_connections(organization_id);
CREATE INDEX hosting_provider_connections_connector ON hosting_provider_connections(connector_id) WHERE connector_id IS NOT NULL;

-- Standalone connectors: a machine running the provider CLI on behalf of an Arcten organisation.
CREATE TABLE hosting_provider_connectors (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    name text NOT NULL CHECK (length(trim(name)) >= 1 AND length(name) <= 120),
    platform text CHECK (platform IN ('windows', 'linux', 'macos')),
    connector_version text,
    cli_version text,
    status text NOT NULL DEFAULT 'pending' CHECK (status IN (
        'pending', 'connected', 'disconnected', 'revoked'
    )),
    last_heartbeat_at timestamptz,
    credential_reference text,
    registered_by uuid REFERENCES users(id) ON DELETE SET NULL,
    registered_at timestamptz NOT NULL DEFAULT now(),
    revoked_at timestamptz,
    UNIQUE (organization_id, name)
);
CREATE INDEX hosting_provider_connectors_org ON hosting_provider_connectors(organization_id);

ALTER TABLE hosting_provider_connections
    ADD CONSTRAINT hosting_provider_connections_connector_fk
    FOREIGN KEY (connector_id) REFERENCES hosting_provider_connectors(id) ON DELETE SET NULL;

-- External server bindings: linking an externally hosted server to an Arcten minecraft_server.
CREATE TABLE external_server_bindings (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    provider_connection_id uuid NOT NULL REFERENCES hosting_provider_connections(id) ON DELETE CASCADE,
    external_server_id text NOT NULL,
    minecraft_server_id uuid UNIQUE REFERENCES minecraft_servers(id) ON DELETE SET NULL,
    external_server_name text NOT NULL,
    external_server_type text,
    external_address text,
    external_port integer,
    external_location text,
    external_status text DEFAULT 'unknown',
    allocated_memory_bytes bigint,
    allocated_storage_bytes bigint,
    allocated_cpu_millis integer,
    capabilities jsonb NOT NULL DEFAULT '{}',
    last_synced_at timestamptz,
    last_seen_at timestamptz,
    metadata jsonb NOT NULL DEFAULT '{}',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    removed_at timestamptz,
    UNIQUE (provider_connection_id, external_server_id)
);
CREATE INDEX external_server_bindings_org ON external_server_bindings(organization_id);
CREATE INDEX external_server_bindings_project ON external_server_bindings(project_id);
CREATE INDEX external_server_bindings_connection ON external_server_bindings(provider_connection_id);
CREATE INDEX external_server_bindings_mc ON external_server_bindings(minecraft_server_id) WHERE minecraft_server_id IS NOT NULL;

-- Provider operations: audit trail of every operation dispatched through a provider.
CREATE TABLE provider_operations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    provider_connection_id uuid NOT NULL REFERENCES hosting_provider_connections(id) ON DELETE CASCADE,
    external_server_binding_id uuid REFERENCES external_server_bindings(id) ON DELETE SET NULL,
    operation_type text NOT NULL,
    status text NOT NULL DEFAULT 'pending' CHECK (status IN (
        'pending', 'running', 'completed', 'failed', 'cancelled', 'timeout'
    )),
    requested_by uuid REFERENCES users(id) ON DELETE SET NULL,
    idempotency_key text,
    started_at timestamptz,
    completed_at timestamptz,
    error_code text,
    sanitised_error text,
    result_metadata jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (provider_connection_id, idempotency_key)
);
CREATE INDEX provider_operations_org ON provider_operations(organization_id);
CREATE INDEX provider_operations_connection ON provider_operations(provider_connection_id);
CREATE INDEX provider_operations_binding ON provider_operations(external_server_binding_id) WHERE external_server_binding_id IS NOT NULL;
CREATE INDEX provider_operations_pending ON provider_operations(status) WHERE status IN ('pending', 'running');

-- Provider sync history: tracks discovery and reconciliation runs.
CREATE TABLE provider_sync_history (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    provider_connection_id uuid NOT NULL REFERENCES hosting_provider_connections(id) ON DELETE CASCADE,
    started_at timestamptz NOT NULL DEFAULT now(),
    completed_at timestamptz,
    status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'failed')),
    discovered_count integer DEFAULT 0,
    updated_count integer DEFAULT 0,
    missing_count integer DEFAULT 0,
    error_count integer DEFAULT 0,
    error_message text
);
CREATE INDEX provider_sync_history_connection ON provider_sync_history(provider_connection_id);

-- Add hosting_provider column to minecraft_servers for unified queries.
ALTER TABLE minecraft_servers ADD COLUMN hosting_provider text;
ALTER TABLE minecraft_servers ADD COLUMN external_binding_id uuid REFERENCES external_server_bindings(id) ON DELETE SET NULL;
CREATE INDEX minecraft_servers_external ON minecraft_servers(external_binding_id) WHERE external_binding_id IS NOT NULL;

-- Migration tables for Phase 5.
CREATE TABLE server_migrations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    source_provider_connection_id uuid REFERENCES hosting_provider_connections(id) ON DELETE SET NULL,
    source_server_id text,
    source_binding_id uuid REFERENCES external_server_bindings(id) ON DELETE SET NULL,
    destination_node_id uuid REFERENCES nodes(id) ON DELETE SET NULL,
    destination_server_id uuid REFERENCES minecraft_servers(id) ON DELETE SET NULL,
    migration_type text NOT NULL CHECK (migration_type IN ('cold', 'pre_copy', 'backup_based')),
    migration_strategy text,
    status text NOT NULL DEFAULT 'planning' CHECK (status IN (
        'planning', 'preflight', 'ready', 'transferring', 'validating',
        'awaiting_cutover', 'cutting_over', 'completed', 'rolled_back',
        'failed', 'cancelled'
    )),
    progress integer DEFAULT 0 CHECK (progress >= 0 AND progress <= 100),
    current_stage text,
    requested_by uuid REFERENCES users(id) ON DELETE SET NULL,
    approved_by uuid REFERENCES users(id) ON DELETE SET NULL,
    scheduled_at timestamptz,
    started_at timestamptz,
    completed_at timestamptz,
    rollback_available_until timestamptz,
    source_backup_id text,
    validation_results jsonb,
    failure_reason text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX server_migrations_org ON server_migrations(organization_id);
CREATE INDEX server_migrations_source ON server_migrations(source_binding_id) WHERE source_binding_id IS NOT NULL;
CREATE INDEX server_migrations_dest ON server_migrations(destination_server_id) WHERE destination_server_id IS NOT NULL;
CREATE INDEX server_migrations_status ON server_migrations(status) WHERE status NOT IN ('completed', 'failed', 'cancelled', 'rolled_back');

CREATE TABLE migration_transfers (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    migration_id uuid NOT NULL REFERENCES server_migrations(id) ON DELETE CASCADE,
    source_path text NOT NULL,
    destination_path text NOT NULL,
    file_size bigint,
    transferred_bytes bigint DEFAULT 0,
    source_checksum text,
    destination_checksum text,
    status text NOT NULL DEFAULT 'pending' CHECK (status IN (
        'pending', 'transferring', 'completed', 'failed', 'skipped'
    )),
    retry_count integer DEFAULT 0,
    completed_at timestamptz
);
CREATE INDEX migration_transfers_migration ON migration_transfers(migration_id);

CREATE TABLE migration_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    migration_id uuid NOT NULL REFERENCES server_migrations(id) ON DELETE CASCADE,
    stage text NOT NULL,
    severity text NOT NULL DEFAULT 'info' CHECK (severity IN ('info', 'warning', 'error', 'critical')),
    message text NOT NULL,
    metadata jsonb,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX migration_events_migration ON migration_events(migration_id);
CREATE INDEX migration_events_severity ON migration_events(severity) WHERE severity IN ('error', 'critical');
