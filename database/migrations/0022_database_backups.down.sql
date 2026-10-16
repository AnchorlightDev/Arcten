DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM database_backups WHERE storage_key IS NOT NULL)
       OR EXISTS (SELECT 1 FROM database_backups WHERE status IN ('running', 'deleting'))
       OR EXISTS (SELECT 1 FROM database_restores WHERE status = 'pending')
       OR EXISTS (SELECT 1 FROM database_backup_schedules WHERE enabled) THEN
        RAISE EXCEPTION 'Cannot revert database backup support while off-node backups, active backup or restore operations, or enabled schedules exist. Remove remote copies and finish or disable backup jobs first.';
    END IF;
END $$;

DROP TABLE database_backup_schedules;
DROP TABLE database_restores;
DROP TABLE database_backups;
