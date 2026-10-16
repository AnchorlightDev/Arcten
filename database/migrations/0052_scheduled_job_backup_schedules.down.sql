DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM service_schedule_backup_schedules WHERE enabled)
       OR EXISTS (SELECT 1 FROM service_schedule_backups WHERE source = 'scheduled' AND status <> 'deleted') THEN
        RAISE EXCEPTION 'Cannot remove scheduled workload backup schedules while any are enabled or scheduled backup objects remain. Disable schedules and remove scheduled copies first.';
    END IF;
END $$;

DROP TABLE service_schedule_backup_schedules;
ALTER TABLE service_schedule_backups DROP COLUMN source;
