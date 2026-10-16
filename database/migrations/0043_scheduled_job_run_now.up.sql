ALTER TABLE service_schedules ADD COLUMN run_requested_at timestamptz;
CREATE INDEX service_schedules_run_requested ON service_schedules(run_requested_at)
    WHERE run_requested_at IS NOT NULL;
