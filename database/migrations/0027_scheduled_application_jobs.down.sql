DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM service_schedule_runs) OR EXISTS (SELECT 1 FROM service_schedules) THEN
        RAISE EXCEPTION 'Cannot remove scheduled application job data. Export or delete schedules and run history first.';
    END IF;
END $$;
DROP TABLE service_schedule_runs;
DROP TABLE service_schedules;
