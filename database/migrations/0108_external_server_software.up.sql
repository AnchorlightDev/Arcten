-- Which build of Paper, Purpur or Velocity each server at a hosting provider runs, and the newest one
-- there is. The worker fills this in by reading the server's own files and the project's website.
CREATE TABLE external_server_software (
    binding_id           uuid PRIMARY KEY REFERENCES external_server_bindings(id) ON DELETE CASCADE,
    project              text CHECK (project IN ('paper', 'purpur', 'velocity')),
    -- What the server runs. NULL until a check has worked it out.
    version              text,
    build                integer,
    -- The newest build of that version, and the newest version of the project.
    latest_build         integer,
    latest_version       text,
    checked_at           timestamptz,
    -- When to check next. Setting it to now asks the worker for a check straight away.
    check_after          timestamptz NOT NULL DEFAULT now(),
    -- Why the last check couldn't tell, in words for the panel.
    error                text,
    -- The last update Arcten asked the provider for, and what the server ran before it. If the
    -- server still runs the same build some minutes later, the update didn't take.
    update_requested_at  timestamptz,
    update_from_version  text,
    update_from_build    integer
);
CREATE INDEX external_server_software_due ON external_server_software(check_after);

-- A countdown can end in a software update, which the provider applies by restarting the server.
ALTER TABLE external_server_restarts
    ADD COLUMN action text NOT NULL DEFAULT 'restart' CHECK (action IN ('restart', 'update_build', 'update_version'));
