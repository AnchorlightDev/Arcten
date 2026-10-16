ALTER TABLE service_schedules
  ADD COLUMN max_concurrent_runs integer NOT NULL DEFAULT 1
    CHECK (max_concurrent_runs BETWEEN 1 AND 10);
ALTER TABLE service_schedules
  ADD CONSTRAINT service_schedules_mount_single_run
    CHECK (persistent_mount_path IS NULL OR max_concurrent_runs = 1);

DROP INDEX service_schedule_one_active_run;
CREATE INDEX service_schedule_runs_active_by_schedule
  ON service_schedule_runs(schedule_id, started_at)
  WHERE status IN ('queued', 'running');
