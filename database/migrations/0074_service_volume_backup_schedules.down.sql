DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM service_volume_backup_schedules WHERE enabled)
       OR EXISTS (SELECT 1 FROM service_volume_backups WHERE source = 'scheduled') THEN
        RAISE EXCEPTION 'Cannot remove service-volume backup schedules while automatic schedules or their recovery points exist.';
    END IF;
END $$;

DROP TABLE service_volume_backup_schedules;
ALTER TABLE service_volume_backups DROP COLUMN source;
