DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM database_servers
    WHERE replication_role = 'retired'
      AND (observed_state <> 'stopped' OR retirement_operation_id IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'Cannot remove retired-primary fencing state while a retired server is not confirmed stopped';
  END IF;
END $$;

DROP INDEX database_servers_retired_cleanup;
ALTER TABLE database_servers DROP COLUMN retirement_retry_at, DROP COLUMN retirement_operation_id;
