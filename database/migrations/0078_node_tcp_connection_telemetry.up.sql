ALTER TABLE node_metrics
  ADD COLUMN tcp_established_connections integer NOT NULL DEFAULT 0 CHECK (tcp_established_connections >= 0),
  ADD COLUMN tcp_syn_received_connections integer NOT NULL DEFAULT 0 CHECK (tcp_syn_received_connections >= 0),
  ADD COLUMN connection_telemetry_available boolean NOT NULL DEFAULT false;
