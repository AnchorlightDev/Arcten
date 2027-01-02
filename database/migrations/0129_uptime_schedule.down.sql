DROP INDEX IF EXISTS uptime_checks_time;
DROP INDEX IF EXISTS uptime_monitors_due;
ALTER TABLE uptime_monitors DROP COLUMN next_check_at;
