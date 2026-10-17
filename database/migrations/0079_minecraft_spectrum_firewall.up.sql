CREATE TABLE minecraft_spectrum_firewalls (
    server_id uuid PRIMARY KEY REFERENCES minecraft_servers(id) ON DELETE CASCADE,
    node_id uuid NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    port integer NOT NULL CHECK (port BETWEEN 1024 AND 65535),
    enabled boolean NOT NULL DEFAULT true,
    range_hash text NOT NULL CHECK (range_hash ~ '^[0-9a-f]{64}$'),
    ranges_fetched_at timestamptz NOT NULL,
    updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX minecraft_spectrum_firewalls_node_enabled ON minecraft_spectrum_firewalls(node_id) WHERE enabled;
