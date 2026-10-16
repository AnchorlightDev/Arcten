DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM service_schedules WHERE run_requested_at IS NOT NULL) THEN
        RAISE EXCEPTION 'Refusing to discard pending manual scheduled-job run requests';
    END IF;
END $$;

DROP INDEX service_schedules_run_requested;
ALTER TABLE service_schedules DROP COLUMN run_requested_at;
