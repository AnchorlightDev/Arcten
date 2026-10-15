-- Milestone 4: Velocity proxies and Minecraft networks.
CREATE TABLE minecraft_networks (
    id                  uuid PRIMARY KEY,
    project_id          uuid NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
    organization_id     uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
    name                text NOT NULL,
    slug                text NOT NULL,
    node_id             uuid NOT NULL REFERENCES nodes(id) ON DELETE RESTRICT,   -- all members run here until multi-node networking (M6)
    secret_cipher       bytea NOT NULL,          -- Velocity modern-forwarding secret, sealed (AAD mc-network-secret:<id>)
    secret_key_version  integer NOT NULL,
    secret_rotated_at   timestamptz NOT NULL DEFAULT now(),
    try_order           text[] NOT NULL DEFAULT '{}',   -- backend names, in the order players are sent on join/fallback
    resource_version    bigint NOT NULL DEFAULT 1,
    created_by          uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at          timestamptz NOT NULL DEFAULT now(),
    updated_at          timestamptz NOT NULL DEFAULT now(),
    deleted_at          timestamptz
);
CREATE UNIQUE INDEX minecraft_networks_slug ON minecraft_networks(project_id, slug) WHERE deleted_at IS NULL;

ALTER TABLE minecraft_servers
    ADD COLUMN kind text NOT NULL DEFAULT 'server' CHECK (kind IN ('server', 'proxy')),
    ADD COLUMN network_id uuid REFERENCES minecraft_networks(id) ON DELETE SET NULL,
    ADD COLUMN backend_name text CHECK (backend_name IS NULL OR backend_name ~ '^[a-z0-9][a-z0-9_-]{0,31}$'),
    ALTER COLUMN port DROP NOT NULL;   -- backends in a network have no public port

ALTER TABLE minecraft_servers DROP CONSTRAINT IF EXISTS minecraft_servers_software_check;
ALTER TABLE minecraft_servers ADD CONSTRAINT minecraft_servers_software_check CHECK (software IN ('paper', 'purpur', 'vanilla', 'velocity', 'custom'));
ALTER TABLE minecraft_servers ADD CONSTRAINT minecraft_servers_port_rule CHECK (port IS NOT NULL OR (network_id IS NOT NULL AND kind = 'server'));
CREATE UNIQUE INDEX minecraft_servers_backend_name ON minecraft_servers(network_id, backend_name) WHERE deleted_at IS NULL AND network_id IS NOT NULL;
CREATE UNIQUE INDEX minecraft_networks_one_proxy ON minecraft_servers(network_id) WHERE deleted_at IS NULL AND kind = 'proxy';
