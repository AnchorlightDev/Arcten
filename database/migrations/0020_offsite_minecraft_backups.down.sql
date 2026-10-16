DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM minecraft_backups WHERE storage_key IS NOT NULL)
       OR EXISTS (SELECT 1 FROM minecraft_backups WHERE status IN ('pending', 'running', 'deleting'))
       OR EXISTS (SELECT 1 FROM minecraft_restores WHERE status = 'pending')
       OR EXISTS (SELECT 1 FROM minecraft_backup_schedules WHERE enabled) THEN
        RAISE EXCEPTION 'Cannot revert off-node Minecraft backup support while remote copies, active backups or restores, or enabled schedules exist. Remove remote archives and finish or disable backup jobs first.';
    END IF;
END $$;

DROP INDEX IF EXISTS minecraft_backups_offsite;
ALTER TABLE minecraft_backups DROP COLUMN IF EXISTS storage_key;
