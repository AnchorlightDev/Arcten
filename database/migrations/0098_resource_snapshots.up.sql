CREATE TABLE resource_snapshots (
    id              bigint GENERATED ALWAYS AS IDENTITY,
    organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    sampled_at      timestamptz NOT NULL DEFAULT now(),
    total_services  integer NOT NULL DEFAULT 0,
    running_services integer NOT NULL DEFAULT 0,
    total_databases integer NOT NULL DEFAULT 0,
    running_databases integer NOT NULL DEFAULT 0,
    total_nodes     integer NOT NULL DEFAULT 0,
    online_nodes    integer NOT NULL DEFAULT 0,
    total_cpu_percent real NOT NULL DEFAULT 0,
    total_memory_bytes bigint NOT NULL DEFAULT 0,
    total_storage_bytes bigint NOT NULL DEFAULT 0,
    total_network_rx_bytes_per_second double precision NOT NULL DEFAULT 0,
    total_network_tx_bytes_per_second double precision NOT NULL DEFAULT 0,
    PRIMARY KEY (id)
);

CREATE INDEX resource_snapshots_org_time ON resource_snapshots(organization_id, sampled_at DESC);
