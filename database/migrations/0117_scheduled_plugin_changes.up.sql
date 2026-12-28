-- A schedule can also turn plugins on or off and restart the server, and can run once at a set moment
-- instead of again and again: when an event ends, for example.
ALTER TABLE minecraft_command_schedules
    -- [{name, enabled}]
    ADD COLUMN plugin_changes jsonb NOT NULL DEFAULT '[]',
    -- How long players are warned before the restart. NULL when the schedule doesn't restart anything.
    ADD COLUMN restart_countdown_seconds integer CHECK (restart_countdown_seconds BETWEEN 60 AND 3600),
    -- For a schedule that runs once. It then has no cron.
    ADD COLUMN run_at timestamptz,
    ALTER COLUMN cron DROP NOT NULL,
    ADD CONSTRAINT minecraft_command_schedules_when CHECK ((cron IS NULL) <> (run_at IS NULL));

-- Plugins Arcten turned off. The jar stays in the plugins folder with ".disabled" after its name, which no server loads.
CREATE TABLE external_disabled_plugins (
    binding_id   uuid NOT NULL REFERENCES external_server_bindings(id) ON DELETE CASCADE,
    -- The jar's name while it is on.
    file_name    text NOT NULL,
    plugin_name  text NOT NULL,
    version      text,
    -- What was known about the jar, put back when it is turned on again.
    known        jsonb NOT NULL,
    disabled_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (binding_id, file_name)
);
