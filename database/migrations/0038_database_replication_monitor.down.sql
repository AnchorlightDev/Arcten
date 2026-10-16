DO $$ BEGIN
    IF EXISTS (
        SELECT 1 FROM database_server_replications WHERE status_operation_id IS NOT NULL
    ) THEN
        RAISE EXCEPTION 'Cannot remove database replication monitor tracking while status checks are pending';
    END IF;
END $$;

DROP INDEX database_server_replications_status_due;
ALTER TABLE database_server_replications DROP COLUMN status_operation_id;
