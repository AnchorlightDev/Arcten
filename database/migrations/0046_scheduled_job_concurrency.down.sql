DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM service_schedules WHERE max_concurrent_runs > 1) THEN
    RAISE EXCEPTION 'Cannot restore single-run scheduling while schedules allow concurrent runs';
  END IF;
  IF EXISTS (
    SELECT service_id FROM service_schedule_runs
    WHERE status IN ('queued', 'running') GROUP BY service_id HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Cannot restore single-run scheduling while multiple runs for a service are active';
  END IF;
END $$;

DROP INDEX service_schedule_runs_active_by_schedule;
CREATE UNIQUE INDEX service_schedule_one_active_run
  ON service_schedule_runs(service_id) WHERE status IN ('queued', 'running');
ALTER TABLE service_schedules DROP CONSTRAINT service_schedules_mount_single_run;
ALTER TABLE service_schedules DROP COLUMN max_concurrent_runs;
