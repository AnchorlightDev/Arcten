DROP INDEX IF EXISTS managed_databases_server;
ALTER TABLE managed_databases DROP COLUMN IF EXISTS server_id;
DROP TABLE IF EXISTS database_servers;
