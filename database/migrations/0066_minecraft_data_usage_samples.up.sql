CREATE TABLE minecraft_data_usage_samples (
    server_id uuid NOT NULL REFERENCES minecraft_servers(id) ON DELETE CASCADE,
    sampled_at timestamptz NOT NULL,
    used_bytes bigint NOT NULL CHECK (used_bytes >= 0),
    inode_count bigint NOT NULL CHECK (inode_count >= 0),
    PRIMARY KEY (server_id, sampled_at)
);

CREATE INDEX minecraft_data_usage_samples_sampled_at_idx
    ON minecraft_data_usage_samples (sampled_at);
