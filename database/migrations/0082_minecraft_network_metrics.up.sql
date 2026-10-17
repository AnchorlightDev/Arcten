ALTER TABLE minecraft_metrics
  ADD COLUMN network_rx_bytes_per_second double precision CHECK (network_rx_bytes_per_second IS NULL OR network_rx_bytes_per_second BETWEEN 0 AND 1000000000000),
  ADD COLUMN network_tx_bytes_per_second double precision CHECK (network_tx_bytes_per_second IS NULL OR network_tx_bytes_per_second BETWEEN 0 AND 1000000000000);

COMMENT ON COLUMN minecraft_metrics.network_rx_bytes_per_second IS 'Recent Docker container receive rate. Null means the agent lacks two valid counter samples.';
COMMENT ON COLUMN minecraft_metrics.network_tx_bytes_per_second IS 'Recent Docker container transmit rate. Null means the agent lacks two valid counter samples.';
