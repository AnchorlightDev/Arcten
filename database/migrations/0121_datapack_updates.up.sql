-- Datapacks are listed and updated beside plugins. Their files are zips in the world's folder. A datapack has no
-- name of its own, so plugin_name is its file name, which an update keeps.
ALTER TABLE external_server_plugins
    ADD COLUMN kind text NOT NULL GENERATED ALWAYS AS (CASE WHEN lower(file_name) LIKE '%.zip' THEN 'datapack' ELSE 'plugin' END) STORED;
-- Look for datapacks now, without waiting for the next check.
UPDATE external_server_plugin_checks SET check_after = now();
