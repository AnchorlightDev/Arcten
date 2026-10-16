ALTER TABLE minecraft_backups ADD COLUMN storage_key text;
CREATE INDEX minecraft_backups_offsite ON minecraft_backups(storage_key) WHERE storage_key IS NOT NULL;
