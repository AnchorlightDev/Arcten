DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM database_backups WHERE protected_at IS NOT NULL)
       OR EXISTS (SELECT 1 FROM minecraft_backups WHERE protected_at IS NOT NULL)
       OR EXISTS (SELECT 1 FROM service_schedule_backups WHERE protected_at IS NOT NULL) THEN
        RAISE EXCEPTION 'Cannot remove protected recovery-point metadata while protected backups exist';
    END IF;
END $$;

DROP INDEX IF EXISTS service_schedule_backups_protected;
DROP INDEX IF EXISTS minecraft_backups_protected;
DROP INDEX IF EXISTS database_backups_protected;

ALTER TABLE service_schedule_backups DROP COLUMN IF EXISTS protected_by, DROP COLUMN IF EXISTS protected_at;
ALTER TABLE minecraft_backups DROP COLUMN IF EXISTS protected_by, DROP COLUMN IF EXISTS protected_at;
ALTER TABLE database_backups DROP COLUMN IF EXISTS protected_by, DROP COLUMN IF EXISTS protected_at;
