-- Plugins whose builds are files on GitHub releases. 'account' is a match by name inside a GitHub account the organisation connected.
ALTER TABLE external_server_plugins DROP CONSTRAINT external_server_plugins_site_check, DROP CONSTRAINT external_server_plugins_matched_by_check;
ALTER TABLE external_server_plugins
    ADD CONSTRAINT external_server_plugins_site_check CHECK (site IN ('modrinth', 'hangar', 'spigot', 'github')),
    ADD CONSTRAINT external_server_plugins_matched_by_check CHECK (matched_by IN ('checksum', 'website', 'link', 'account'));
ALTER TABLE external_plugin_links DROP CONSTRAINT external_plugin_links_site_check;
ALTER TABLE external_plugin_links ADD CONSTRAINT external_plugin_links_site_check CHECK (site IN ('modrinth', 'hangar', 'spigot', 'github'));
-- Jars whose build never filled its version in are read again: their file name tells it now.
UPDATE external_server_plugins SET sha512 = NULL WHERE version LIKE '%${%' OR version LIKE '@%@';
-- Look for GitHub releases soon, rather than at the next check hours from now.
UPDATE external_server_plugin_checks SET check_after = now() WHERE check_after > now();
