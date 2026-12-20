-- Revert hosting provider schema reconciliation.

ALTER TABLE provider_sync_history RENAME COLUMN connection_id TO provider_connection_id;
ALTER TABLE provider_operations RENAME COLUMN connection_id TO provider_connection_id;
ALTER TABLE external_server_bindings RENAME COLUMN connection_id TO provider_connection_id;
ALTER TABLE external_server_bindings RENAME COLUMN external_name TO external_server_name;
ALTER TABLE external_server_bindings DROP COLUMN IF EXISTS external_edition;
ALTER TABLE external_server_bindings DROP COLUMN IF EXISTS external_software;
ALTER TABLE external_server_bindings DROP COLUMN IF EXISTS external_version;
ALTER TABLE external_server_bindings DROP COLUMN IF EXISTS external_metadata;
ALTER TABLE external_server_bindings DROP COLUMN IF EXISTS imported_at;
ALTER TABLE hosting_provider_connections RENAME COLUMN label TO display_name;
ALTER TABLE hosting_provider_connections RENAME COLUMN account_id TO external_account_id;
ALTER TABLE hosting_provider_connections RENAME COLUMN account_name TO external_account_name;
ALTER TABLE hosting_provider_connections RENAME COLUMN last_sync_at TO last_successful_sync_at;
ALTER TABLE hosting_provider_connections RENAME COLUMN last_sync_error TO last_error_message;
ALTER TABLE hosting_provider_connections DROP COLUMN IF EXISTS encrypted_auth;
ALTER TABLE hosting_provider_connections DROP COLUMN IF EXISTS auth_key_version;
