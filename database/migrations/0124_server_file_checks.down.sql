ALTER TABLE external_plugin_updates ALTER COLUMN countdown_seconds SET DEFAULT 300;
ALTER TABLE external_server_restart_schedules ALTER COLUMN countdown_seconds SET DEFAULT 300;
DROP TABLE external_server_files;
DROP TABLE external_server_file_checks;
