ALTER TABLE database_server_replications
    ADD COLUMN auto_failover_enabled boolean NOT NULL DEFAULT false,
    ADD COLUMN auto_failover_state text NOT NULL DEFAULT 'disabled'
        CHECK (auto_failover_state IN ('disabled', 'armed', 'stopping_primary', 'checking_standby', 'restarting_primary', 'promoting', 'blocked', 'completed')),
    ADD COLUMN auto_failover_operation_id uuid REFERENCES operations(id) ON DELETE RESTRICT,
    ADD COLUMN auto_failover_error text,
    ADD COLUMN consecutive_failures integer NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0);

CREATE INDEX database_server_replications_auto_failover_due
    ON database_server_replications(updated_at)
    WHERE auto_failover_enabled AND auto_failover_state = 'armed';
