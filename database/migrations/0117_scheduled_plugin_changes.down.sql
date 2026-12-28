-- Jars that were turned off stay on the servers, with ".disabled" after their name.
DROP TABLE external_disabled_plugins;
-- Schedules the version before can't run.
DELETE FROM minecraft_command_schedules WHERE cron IS NULL OR cardinality(commands) = 0;
ALTER TABLE minecraft_command_schedules
    DROP CONSTRAINT minecraft_command_schedules_when,
    ALTER COLUMN cron SET NOT NULL,
    DROP COLUMN run_at,
    DROP COLUMN restart_countdown_seconds,
    DROP COLUMN plugin_changes;
