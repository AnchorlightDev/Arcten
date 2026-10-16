ALTER TABLE database_servers
  ADD COLUMN retirement_operation_id uuid REFERENCES operations(id) ON DELETE RESTRICT,
  ADD COLUMN retirement_retry_at timestamptz;

CREATE INDEX database_servers_retired_cleanup
  ON database_servers(retirement_retry_at, node_id)
  WHERE replication_role = 'retired';
