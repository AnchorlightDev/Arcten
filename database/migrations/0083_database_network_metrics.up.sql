CREATE TABLE database_metrics (
  database_id uuid NOT NULL REFERENCES managed_databases(id) ON DELETE CASCADE,
  sampled_at timestamptz NOT NULL DEFAULT now(),
  network_rx_bytes_per_second double precision CHECK (network_rx_bytes_per_second IS NULL OR network_rx_bytes_per_second BETWEEN 0 AND 1000000000000),
  network_tx_bytes_per_second double precision CHECK (network_tx_bytes_per_second IS NULL OR network_tx_bytes_per_second BETWEEN 0 AND 1000000000000),
  PRIMARY KEY (database_id, sampled_at)
);

CREATE INDEX database_metrics_recent ON database_metrics(database_id, sampled_at DESC);
CREATE INDEX database_metrics_sampled_at ON database_metrics(sampled_at);

COMMENT ON TABLE database_metrics IS 'Dedicated per-container database network rates only; pooled shared servers are excluded because traffic cannot be attributed to a logical database.';
