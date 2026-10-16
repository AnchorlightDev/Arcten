DROP INDEX IF EXISTS minecraft_backups_offsite;
ALTER TABLE minecraft_backups DROP COLUMN IF EXISTS storage_key;
