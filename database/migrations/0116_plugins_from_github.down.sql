DELETE FROM external_plugin_links WHERE site = 'github';
UPDATE external_plugin_updates SET status = 'cancelled', note = 'Cancelled before anything was changed.' WHERE status = 'queued' AND items @> '[{"site": "github"}]';
UPDATE external_server_plugins
SET site = NULL, project_id = NULL, matched_by = NULL, installed_version_id = NULL, project_title = NULL, project_url = NULL, icon_url = NULL,
    latest_version = NULL, latest_version_id = NULL, update_available = false, installable = false, note = NULL, error = NULL
WHERE site = 'github';
ALTER TABLE external_plugin_links DROP CONSTRAINT external_plugin_links_site_check;
ALTER TABLE external_plugin_links ADD CONSTRAINT external_plugin_links_site_check CHECK (site IN ('modrinth', 'hangar', 'spigot'));
ALTER TABLE external_server_plugins DROP CONSTRAINT external_server_plugins_site_check, DROP CONSTRAINT external_server_plugins_matched_by_check;
ALTER TABLE external_server_plugins
    ADD CONSTRAINT external_server_plugins_site_check CHECK (site IN ('modrinth', 'hangar', 'spigot')),
    ADD CONSTRAINT external_server_plugins_matched_by_check CHECK (matched_by IN ('checksum', 'website', 'link'));
