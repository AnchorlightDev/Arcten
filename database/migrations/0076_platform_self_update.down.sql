DROP TABLE platform_update_runs;
DELETE FROM platform_settings WHERE key IN ('platform_updates', 'platform_updater');
