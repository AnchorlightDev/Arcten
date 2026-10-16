ALTER TABLE database_server_replications
    ADD COLUMN status_operation_id uuid REFERENCES operations(id) ON DELETE RESTRICT;

CREATE INDEX database_server_replications_status_due
    ON database_server_replications(updated_at)
    WHERE status IN ('streaming', 'lagging') AND status_operation_id IS NULL;
