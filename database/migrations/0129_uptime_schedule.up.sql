-- When each monitor is due. Monitors made before anything checked them are due straight away.
ALTER TABLE uptime_monitors ADD COLUMN next_check_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX uptime_monitors_due ON uptime_monitors(next_check_at) WHERE enabled;
-- For deleting old checks.
CREATE INDEX uptime_checks_time ON uptime_checks(checked_at);
