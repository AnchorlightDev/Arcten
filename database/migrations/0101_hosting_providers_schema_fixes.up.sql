-- Reconcile hosting provider tables with application code column names.

-- hosting_provider_connections: rename columns and add encryption-at-rest fields.
ALTER TABLE hosting_provider_connections RENAME COLUMN display_name TO label;
ALTER TABLE hosting_provider_connections RENAME COLUMN external_account_id TO account_id;
ALTER TABLE hosting_provider_connections RENAME COLUMN external_account_name TO account_name;
ALTER TABLE hosting_provider_connections RENAME COLUMN last_successful_sync_at TO last_sync_at;
ALTER TABLE hosting_provider_connections RENAME COLUMN last_error_message TO last_sync_error;
ALTER TABLE hosting_provider_connections DROP COLUMN IF EXISTS credential_reference;
ALTER TABLE hosting_provider_connections DROP COLUMN IF EXISTS last_attempted_sync_at;
ALTER TABLE hosting_provider_connections DROP COLUMN IF EXISTS last_error_code;
ALTER TABLE hosting_provider_connections DROP COLUMN IF EXISTS last_authenticated_at;
ALTER TABLE hosting_provider_connections DROP COLUMN IF EXISTS authentication_type;
ALTER TABLE hosting_provider_connections DROP COLUMN IF EXISTS disconnected_at;
ALTER TABLE hosting_provider_connections ADD COLUMN encrypted_auth bytea;
ALTER TABLE hosting_provider_connections ADD COLUMN auth_key_version integer NOT NULL DEFAULT 1;

-- Drop the old unique constraint and recreate with renamed column.
ALTER TABLE hosting_provider_connections DROP CONSTRAINT IF EXISTS hosting_provider_connections_organization_id_provider_type_e_key;
ALTER TABLE hosting_provider_connections ADD CONSTRAINT hosting_provider_connections_org_type_account
    UNIQUE (organization_id, provider_type, account_id);

-- external_server_bindings: rename columns and add missing ones.
ALTER TABLE external_server_bindings RENAME COLUMN provider_connection_id TO connection_id;
ALTER TABLE external_server_bindings RENAME COLUMN external_server_name TO external_name;
ALTER TABLE external_server_bindings DROP COLUMN IF EXISTS external_server_type;
ALTER TABLE external_server_bindings DROP COLUMN IF EXISTS external_location;
ALTER TABLE external_server_bindings DROP COLUMN IF EXISTS allocated_memory_bytes;
ALTER TABLE external_server_bindings DROP COLUMN IF EXISTS allocated_storage_bytes;
ALTER TABLE external_server_bindings DROP COLUMN IF EXISTS allocated_cpu_millis;
ALTER TABLE external_server_bindings DROP COLUMN IF EXISTS capabilities;
ALTER TABLE external_server_bindings DROP COLUMN IF EXISTS metadata;
ALTER TABLE external_server_bindings DROP COLUMN IF EXISTS last_synced_at;
ALTER TABLE external_server_bindings DROP COLUMN IF EXISTS removed_at;
ALTER TABLE external_server_bindings ADD COLUMN external_edition text DEFAULT 'unknown';
ALTER TABLE external_server_bindings ADD COLUMN external_software text;
ALTER TABLE external_server_bindings ADD COLUMN external_version text;
ALTER TABLE external_server_bindings ADD COLUMN external_metadata jsonb NOT NULL DEFAULT '{}';
ALTER TABLE external_server_bindings ADD COLUMN imported_at timestamptz;

-- Recreate the unique constraint with renamed column.
ALTER TABLE external_server_bindings DROP CONSTRAINT IF EXISTS external_server_bindings_provider_connection_id_external_se_key;
ALTER TABLE external_server_bindings ADD CONSTRAINT external_server_bindings_connection_external
    UNIQUE (connection_id, external_server_id);

-- Recreate foreign key constraint on connection_id.
ALTER TABLE external_server_bindings DROP CONSTRAINT IF EXISTS external_server_bindings_provider_connection_id_fkey;
ALTER TABLE external_server_bindings ADD CONSTRAINT external_server_bindings_connection_fk
    FOREIGN KEY (connection_id) REFERENCES hosting_provider_connections(id) ON DELETE CASCADE;

-- Recreate index with renamed column.
DROP INDEX IF EXISTS external_server_bindings_connection;
CREATE INDEX external_server_bindings_connection ON external_server_bindings(connection_id);

-- provider_operations: rename column.
ALTER TABLE provider_operations RENAME COLUMN provider_connection_id TO connection_id;
ALTER TABLE provider_operations DROP CONSTRAINT IF EXISTS provider_operations_provider_connection_id_idempotency_key_key;
ALTER TABLE provider_operations ADD CONSTRAINT provider_operations_connection_idempotency
    UNIQUE (connection_id, idempotency_key);
ALTER TABLE provider_operations DROP CONSTRAINT IF EXISTS provider_operations_provider_connection_id_fkey;
ALTER TABLE provider_operations ADD CONSTRAINT provider_operations_connection_fk
    FOREIGN KEY (connection_id) REFERENCES hosting_provider_connections(id) ON DELETE CASCADE;
DROP INDEX IF EXISTS provider_operations_connection;
CREATE INDEX provider_operations_connection ON provider_operations(connection_id);

-- provider_sync_history: rename column.
ALTER TABLE provider_sync_history RENAME COLUMN provider_connection_id TO connection_id;
ALTER TABLE provider_sync_history DROP CONSTRAINT IF EXISTS provider_sync_history_provider_connection_id_fkey;
ALTER TABLE provider_sync_history ADD CONSTRAINT provider_sync_history_connection_fk
    FOREIGN KEY (connection_id) REFERENCES hosting_provider_connections(id) ON DELETE CASCADE;
DROP INDEX IF EXISTS provider_sync_history_connection;
CREATE INDEX provider_sync_history_connection ON provider_sync_history(connection_id);

-- provider_sync_history: add missing columns used by worker.
ALTER TABLE provider_sync_history ADD COLUMN organization_id uuid REFERENCES organizations(id) ON DELETE CASCADE;
ALTER TABLE provider_sync_history ADD COLUMN sync_type text DEFAULT 'periodic' CHECK (sync_type IN ('periodic', 'manual', 'discovery'));
ALTER TABLE provider_sync_history RENAME COLUMN discovered_count TO servers_found;
ALTER TABLE provider_sync_history DROP COLUMN IF EXISTS updated_count;
ALTER TABLE provider_sync_history DROP COLUMN IF EXISTS missing_count;
ALTER TABLE provider_sync_history DROP COLUMN IF EXISTS error_count;
