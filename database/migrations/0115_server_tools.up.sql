-- Three tools for every Minecraft server, Arcten's own and those at a hosting provider: undoing a plugin
-- update, looking after players (which needs no table), and commands on a schedule.

-- The jar a plugin update replaced. It is moved aside on the server itself, so it can be put back. One per plugin.
CREATE TABLE external_plugin_previous (
    binding_id        uuid NOT NULL REFERENCES external_server_bindings(id) ON DELETE CASCADE,
    -- In lower case.
    plugin_name       text NOT NULL,
    -- The jar that is in the plugins folder now.
    file_name         text NOT NULL,
    version           text,
    -- The jar it replaced: its name in the plugins folder, where it is kept now, and its version.
    previous_file     text NOT NULL,
    kept_path         text NOT NULL,
    previous_version  text,
    replaced_at       timestamptz NOT NULL DEFAULT now(),
    -- When the server's log was read after it first started with the new version, and what was wrong with it.
    checked_at        timestamptz,
    problem           text,
    PRIMARY KEY (binding_id, plugin_name)
);

-- When a server was last seen to come online. It tells whether it started after an update. Coming back into
-- sight after a while of not being seen isn't a start. Arcten's own servers say when they started.
ALTER TABLE external_server_bindings ADD COLUMN online_since timestamptz;
CREATE FUNCTION note_server_online() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.connection_id IS NULL THEN SELECT started_at INTO NEW.online_since FROM minecraft_servers WHERE id = NEW.id;
    ELSIF NEW.external_status = 'online' AND OLD.external_status NOT IN ('online', 'unknown') THEN NEW.online_since := now(); END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER external_server_online BEFORE UPDATE ON external_server_bindings FOR EACH ROW EXECUTE FUNCTION note_server_online();

-- Console commands sent at set times.
CREATE TABLE minecraft_command_schedules (
    id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id    uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    name               text NOT NULL,
    commands           text[] NOT NULL,
    cron               text NOT NULL,
    time_zone          text NOT NULL,
    -- Skip a server nobody is on.
    only_with_players  boolean NOT NULL DEFAULT false,
    enabled            boolean NOT NULL DEFAULT true,
    next_run_at        timestamptz,
    -- Someone asked for a run outside the schedule.
    run_requested_at   timestamptz,
    created_by         uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX minecraft_command_schedules_org ON minecraft_command_schedules(organization_id);
CREATE INDEX minecraft_command_schedules_due ON minecraft_command_schedules(next_run_at) WHERE enabled;

CREATE TABLE minecraft_command_schedule_servers (
    schedule_id  uuid NOT NULL REFERENCES minecraft_command_schedules(id) ON DELETE CASCADE,
    binding_id   uuid NOT NULL REFERENCES external_server_bindings(id) ON DELETE CASCADE,
    PRIMARY KEY (schedule_id, binding_id)
);

CREATE TABLE minecraft_command_runs (
    id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    schedule_id  uuid NOT NULL REFERENCES minecraft_command_schedules(id) ON DELETE CASCADE,
    binding_id   uuid NOT NULL REFERENCES external_server_bindings(id) ON DELETE CASCADE,
    ran_at       timestamptz NOT NULL DEFAULT now(),
    status       text NOT NULL CHECK (status IN ('done', 'skipped', 'failed')),
    detail       text
);
CREATE INDEX minecraft_command_runs_latest ON minecraft_command_runs(schedule_id, binding_id, ran_at DESC);
