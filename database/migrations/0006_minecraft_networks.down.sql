DROP INDEX IF EXISTS minecraft_networks_one_proxy, minecraft_servers_backend_name;
ALTER TABLE minecraft_servers DROP CONSTRAINT IF EXISTS minecraft_servers_port_rule;
ALTER TABLE minecraft_servers DROP COLUMN IF EXISTS backend_name, DROP COLUMN IF EXISTS network_id, DROP COLUMN IF EXISTS kind;
DROP TABLE IF EXISTS minecraft_networks;
