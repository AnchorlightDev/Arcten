DROP TABLE minecraft_command_runs;
DROP TABLE minecraft_command_schedule_servers;
DROP TABLE minecraft_command_schedules;
DROP TRIGGER external_server_online ON external_server_bindings;
DROP FUNCTION note_server_online();
ALTER TABLE external_server_bindings DROP COLUMN online_since;
-- The jars that were moved aside stay on the servers, in /arcten-old-plugins.
DROP TABLE external_plugin_previous;
