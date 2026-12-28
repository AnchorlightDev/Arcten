-- PGM and its companion plugins, whose builds are only on dl.pgm.fyi.
ALTER TABLE external_server_plugins DROP CONSTRAINT external_server_plugins_site_check;
ALTER TABLE external_server_plugins ADD CONSTRAINT external_server_plugins_site_check CHECK (site IN ('modrinth', 'hangar', 'spigot', 'github', 'pgm'));
ALTER TABLE external_plugin_links DROP CONSTRAINT external_plugin_links_site_check;
ALTER TABLE external_plugin_links ADD CONSTRAINT external_plugin_links_site_check CHECK (site IN ('modrinth', 'hangar', 'spigot', 'github', 'pgm'));
