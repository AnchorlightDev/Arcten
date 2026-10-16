DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM database_server_replications
    WHERE auto_failover_enabled OR auto_failover_state NOT IN ('disabled', 'armed')
  ) THEN
    RAISE EXCEPTION 'Cannot remove automatic database failover state while policies or recovery attempts exist';
  END IF;
END $$;

DROP INDEX database_server_replications_auto_failover_due;
ALTER TABLE database_server_replications
    DROP COLUMN consecutive_failures,
    DROP COLUMN auto_failover_error,
    DROP COLUMN auto_failover_operation_id,
    DROP COLUMN auto_failover_state,
    DROP COLUMN auto_failover_enabled;
