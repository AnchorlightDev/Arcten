ALTER TABLE minecraft_servers DROP COLUMN IF EXISTS plugins_checked_at, DROP COLUMN IF EXISTS plugin_auto_update;
DROP TABLE IF EXISTS mc_plugins;
