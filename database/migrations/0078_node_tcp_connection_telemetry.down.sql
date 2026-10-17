ALTER TABLE node_metrics
  DROP COLUMN connection_telemetry_available,
  DROP COLUMN tcp_syn_received_connections,
  DROP COLUMN tcp_established_connections;
