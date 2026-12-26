-- Restarts of servers at a hosting provider, with a countdown that warns players first.
-- A person asks for one ('manual'), or the daily schedule below creates one ('daily').
-- The worker sends the warnings and then restarts the server.
CREATE TABLE external_server_restarts (
    id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    binding_id        uuid NOT NULL REFERENCES external_server_bindings(id) ON DELETE CASCADE,
    organization_id   uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    source            text NOT NULL CHECK (source IN ('manual', 'daily')),
    requested_by      uuid REFERENCES users(id) ON DELETE SET NULL,
    reason            text NOT NULL DEFAULT '',
    countdown_seconds integer NOT NULL CHECK (countdown_seconds BETWEEN 0 AND 3600),
    restart_at        timestamptz NOT NULL,
    -- pending: counting down. restarting: the worker is restarting it now. cancelling: someone
    -- cancelled it and players haven't been told yet. The rest are finished.
    status            text NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending', 'restarting', 'cancelling', 'cancelled', 'done', 'failed')),
    -- How many seconds were left when players were last warned. NULL until the first warning.
    warned_at_seconds integer,
    error             text,
    created_at        timestamptz NOT NULL DEFAULT now(),
    finished_at       timestamptz
);
-- One countdown per server at a time.
CREATE UNIQUE INDEX external_server_restarts_one_open ON external_server_restarts(binding_id)
    WHERE status IN ('pending', 'restarting', 'cancelling');
CREATE INDEX external_server_restarts_binding ON external_server_restarts(binding_id, created_at DESC);

-- The daily restart of one server. Without a row, the server has none.
CREATE TABLE external_server_restart_schedules (
    binding_id        uuid PRIMARY KEY REFERENCES external_server_bindings(id) ON DELETE CASCADE,
    enabled           boolean NOT NULL DEFAULT false,
    -- Restart at the quietest hour once Arcten has enough player history. Until then restart_time is used.
    use_quietest      boolean NOT NULL DEFAULT true,
    restart_time      text NOT NULL DEFAULT '04:00' CHECK (restart_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
    time_zone         text NOT NULL DEFAULT 'UTC',
    countdown_seconds integer NOT NULL DEFAULT 300 CHECK (countdown_seconds BETWEEN 60 AND 3600),
    -- When the schedule last started a countdown, so it can't start two for the same day.
    last_scheduled_at timestamptz,
    updated_at        timestamptz NOT NULL DEFAULT now()
);
