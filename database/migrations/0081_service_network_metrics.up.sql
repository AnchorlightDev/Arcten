ALTER TABLE service_metrics
    ADD COLUMN network_rx_bytes_per_second double precision CHECK (network_rx_bytes_per_second IS NULL OR network_rx_bytes_per_second >= 0),
    ADD COLUMN network_tx_bytes_per_second double precision CHECK (network_tx_bytes_per_second IS NULL OR network_tx_bytes_per_second >= 0);

COMMENT ON COLUMN service_metrics.network_rx_bytes_per_second IS
    'Recent Docker container receive rate in bytes per second; null when the agent cannot derive a rate from monotonic counters.';
COMMENT ON COLUMN service_metrics.network_tx_bytes_per_second IS
    'Recent Docker container transmit rate in bytes per second; null when the agent cannot derive a rate from monotonic counters.';
