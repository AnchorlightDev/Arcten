-- Where a plugin's logo is, on the site it comes from.
ALTER TABLE external_server_plugins ADD COLUMN icon_url text;
ALTER TABLE mc_plugins ADD COLUMN icon_url text;
-- Look the plugins up again now, so their logos show without waiting for the next check.
UPDATE external_server_plugin_checks SET check_after = now();
