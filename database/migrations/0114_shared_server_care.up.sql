-- Restarts with a warning, software and plugin updates, the Arcten plugin, lag reports and player history
-- were built for servers at a hosting provider. From here on they look after Arcten's own Minecraft
-- servers too, through the same tables and the same code.
--
-- Every one of those tables hangs off external_server_bindings. So an own server gets a row there as well,
-- with the server's own id and without a connection. A trigger keeps that row in step with
-- minecraft_servers, so nothing else has to know it exists.

ALTER TABLE external_server_bindings ALTER COLUMN connection_id DROP NOT NULL;

-- Whether new versions of a plugin are installed without asking. They load at the next restart.
ALTER TABLE external_server_plugins ADD COLUMN auto_update boolean NOT NULL DEFAULT false;
-- What auto_update starts as for a plugin that is new on the server.
ALTER TABLE external_server_bindings ADD COLUMN plugin_auto_update boolean NOT NULL DEFAULT false;

-- An own server's node reports how a restart went some time after it was asked for.
ALTER TABLE external_server_restarts ADD COLUMN operation_id uuid;

CREATE FUNCTION mirror_minecraft_server() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        DELETE FROM external_server_bindings WHERE id = OLD.id AND connection_id IS NULL;
        RETURN OLD;
    END IF;
    IF NEW.deleted_at IS NOT NULL THEN
        DELETE FROM external_server_bindings WHERE id = NEW.id AND connection_id IS NULL;
        RETURN NEW;
    END IF;
    INSERT INTO external_server_bindings AS b
        (id, organization_id, project_id, connection_id, external_server_id, minecraft_server_id, external_name, external_status,
         external_port, external_edition, external_software, external_version, external_metadata, last_seen_at, plugin_auto_update)
    VALUES
        (NEW.id, NEW.organization_id, NEW.project_id, NULL, NEW.id::text, NEW.id, NEW.name,
         CASE NEW.observed_state
             WHEN 'running' THEN 'online' WHEN 'stopped' THEN 'offline' WHEN 'provisioning' THEN 'starting' WHEN 'failed' THEN 'crashed'
             WHEN 'starting' THEN 'starting' WHEN 'stopping' THEN 'stopping' WHEN 'crashed' THEN 'crashed' ELSE 'unknown' END,
         NEW.port, NEW.edition, NEW.software, NEW.mc_version,
         jsonb_build_object('gameType', 'minecraft', 'playersOnline', NEW.players_online, 'maxPlayers', NEW.players_max, 'allocatedMemoryBytes', NEW.memory_bytes),
         NEW.observed_at, NEW.plugin_auto_update)
    ON CONFLICT (id) DO UPDATE SET
        organization_id = excluded.organization_id, project_id = excluded.project_id, external_name = excluded.external_name,
        external_status = excluded.external_status, external_port = excluded.external_port, external_edition = excluded.external_edition,
        external_software = excluded.external_software, external_version = excluded.external_version,
        external_metadata = excluded.external_metadata, last_seen_at = excluded.last_seen_at,
        plugin_auto_update = excluded.plugin_auto_update, updated_at = now();
    IF TG_OP = 'UPDATE' THEN
        -- It started again: what it runs may have changed, and the Arcten plugin has yet to report.
        IF NEW.started_at IS DISTINCT FROM OLD.started_at THEN
            UPDATE external_server_software SET check_after = LEAST(check_after, now() + interval '1 minute') WHERE binding_id = NEW.id;
            UPDATE external_server_companions SET running = false, poll_after = now() + interval '1 minute' WHERE binding_id = NEW.id;
        END IF;
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER minecraft_servers_mirror AFTER INSERT OR UPDATE OR DELETE ON minecraft_servers
    FOR EACH ROW EXECUTE FUNCTION mirror_minecraft_server();

-- The servers that are there already.
UPDATE minecraft_servers SET updated_at = updated_at WHERE deleted_at IS NULL;

-- Plugins set to update by themselves stay that way. The rest of each row is filled in by the first check.
INSERT INTO external_server_plugins (binding_id, file_name, auto_update)
SELECT p.server_id, p.filename, true
FROM mc_plugins p JOIN minecraft_servers m ON m.id = p.server_id
WHERE p.auto_update AND m.deleted_at IS NULL AND m.software IN ('paper', 'purpur', 'velocity')
ON CONFLICT DO NOTHING;
