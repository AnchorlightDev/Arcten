DROP TABLE IF EXISTS minecraft_metrics, minecraft_restores, minecraft_backups, minecraft_console_lines, minecraft_servers CASCADE;
DELETE FROM platform_settings WHERE key = 'minecraft';
