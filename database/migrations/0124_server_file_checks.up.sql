-- Malware checks of a server's files other than its plugins and datapacks (see packages/core/src/server-files.ts).
CREATE TABLE external_server_file_checks (
    binding_id   uuid PRIMARY KEY REFERENCES external_server_bindings(id) ON DELETE CASCADE,
    check_after  timestamptz NOT NULL DEFAULT now(),
    -- When someone last asked for a check. One asked for during a check is done after it.
    asked_at     timestamptz,
    -- The last check that got to the end.
    checked_at   timestamptz,
    -- False when that one had to leave files out, because there are too many folders.
    complete     boolean NOT NULL DEFAULT true,
    error        text,
    -- The check under way. It goes on where it stopped: `folders` are still to be looked in.
    started_at   timestamptz,
    folders      jsonb NOT NULL DEFAULT '[]',
    folders_seen int NOT NULL DEFAULT 0,
    left_out     boolean NOT NULL DEFAULT false
);

CREATE TABLE external_server_files (
    binding_id    uuid NOT NULL REFERENCES external_server_bindings(id) ON DELETE CASCADE,
    path          text NOT NULL,
    file_size     bigint,
    file_modified text,
    sha512        text,
    -- As in external_server_plugins. NULL when the file couldn't be read, and `error` says why.
    scan_version  int NOT NULL,
    scan_result   text CHECK (scan_result IN ('clean', 'suspicious', 'malware', 'unread')),
    scan_signs    text[] NOT NULL DEFAULT '{}',
    error         text,
    seen_at       timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (binding_id, path)
);

-- Players are warned for 15 minutes unless someone picks another time.
ALTER TABLE external_server_restart_schedules ALTER COLUMN countdown_seconds SET DEFAULT 900;
ALTER TABLE external_plugin_updates ALTER COLUMN countdown_seconds SET DEFAULT 900;
