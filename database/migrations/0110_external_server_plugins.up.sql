-- Plugins on servers at a hosting provider: what each jar is, where it comes from, and its newest version.
CREATE TABLE external_server_plugins (
    binding_id         uuid NOT NULL REFERENCES external_server_bindings(id) ON DELETE CASCADE,
    file_name          text NOT NULL,
    file_size          bigint,
    -- As the provider reports it. A jar whose size or time changes is read again.
    file_modified      text,
    -- NULL until the jar has been read. Setting it back to NULL has the jar read again.
    sha512             text,
    sha256             text,
    -- What the jar says it is. A NULL name means it isn't a plugin Arcten can read.
    plugin_name        text,
    version            text,
    website            text,
    site               text CHECK (site IN ('modrinth', 'hangar', 'spigot')),
    project_id         text,
    -- The version on the site this jar is known to be, when the site or an install by Arcten says so.
    installed_version_id text,
    -- How the project is known: the site knows the file, the jar names its page, or a person linked it.
    matched_by         text CHECK (matched_by IN ('checksum', 'website', 'link')),
    project_title      text,
    project_url        text,
    latest_version     text,
    latest_version_id  text,
    update_available   boolean NOT NULL DEFAULT false,
    -- Whether Arcten can fetch the newest version itself, and if not, why.
    installable        boolean NOT NULL DEFAULT false,
    note               text,
    error              text,
    PRIMARY KEY (binding_id, file_name)
);

CREATE TABLE external_server_plugin_checks (
    binding_id   uuid PRIMARY KEY REFERENCES external_server_bindings(id) ON DELETE CASCADE,
    checked_at   timestamptz,
    check_after  timestamptz NOT NULL DEFAULT now(),
    error        text
);
CREATE INDEX external_server_plugin_checks_due ON external_server_plugin_checks(check_after);

-- Plugins a person has linked to their page. One link counts on every server of the organisation.
CREATE TABLE external_plugin_links (
    organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    -- In lower case.
    plugin_name      text NOT NULL,
    site             text NOT NULL CHECK (site IN ('modrinth', 'hangar', 'spigot')),
    project_id       text NOT NULL,
    created_by       uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at       timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, plugin_name)
);

-- Approved updates, one row per server and approval.
CREATE TABLE external_plugin_updates (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    binding_id       uuid NOT NULL REFERENCES external_server_bindings(id) ON DELETE CASCADE,
    organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    requested_by     uuid REFERENCES users(id) ON DELETE SET NULL,
    -- [{file, name, from, to, versionId, site, projectId, status, newFile, error}]
    items            jsonb NOT NULL,
    status           text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'installing', 'waiting', 'done', 'failed', 'cancelled')),
    -- 'none' leaves the restart to someone else, 'now' warns players and restarts, 'quiet' waits for restart_at.
    restart          text NOT NULL CHECK (restart IN ('none', 'now', 'quiet')),
    countdown_seconds integer NOT NULL DEFAULT 300 CHECK (countdown_seconds BETWEEN 60 AND 3600),
    restart_at       timestamptz,
    note             text,
    created_at       timestamptz NOT NULL DEFAULT now(),
    started_at       timestamptz,
    installed_at     timestamptz
);
CREATE INDEX external_plugin_updates_binding ON external_plugin_updates(binding_id, created_at DESC);
-- One at a time on a server.
CREATE UNIQUE INDEX external_plugin_updates_open ON external_plugin_updates(binding_id) WHERE status IN ('queued', 'installing', 'waiting');
