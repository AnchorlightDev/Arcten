DROP TRIGGER minecraft_servers_mirror ON minecraft_servers;
DROP FUNCTION mirror_minecraft_server();
ALTER TABLE external_server_restarts DROP COLUMN operation_id;
ALTER TABLE external_server_plugins DROP COLUMN auto_update;
ALTER TABLE external_server_bindings DROP COLUMN plugin_auto_update;
DELETE FROM external_server_bindings WHERE connection_id IS NULL;
ALTER TABLE external_server_bindings ALTER COLUMN connection_id SET NOT NULL;
