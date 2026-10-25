-- Plugin/mod update tracking: where each installed jar came from, the newest compatible version,
-- and whether Arcten applies updates automatically. Modrinth jars are identified by their SHA-512,
-- so jars installed any way are recognised; SpigotMC jars are tracked when installed through Arcten.
CREATE TABLE mc_plugins (
    server_id              uuid NOT NULL REFERENCES minecraft_servers(id) ON DELETE CASCADE,
    filename               text NOT NULL,
    sha512                 text,
    source                 text NOT NULL CHECK (source IN ('modrinth', 'spigot')),
    project_id             text NOT NULL,
    project_title          text,
    version_id             text NOT NULL,
    version_number         text,
    latest_version_id      text,
    latest_version_number  text,
    auto_update            boolean NOT NULL DEFAULT false,
    applied_at             timestamptz,
    last_error             text,
    checked_at             timestamptz,
    updated_at             timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (server_id, filename)
);

ALTER TABLE minecraft_servers
    ADD COLUMN plugin_auto_update boolean NOT NULL DEFAULT false,
    ADD COLUMN plugins_checked_at timestamptz;
