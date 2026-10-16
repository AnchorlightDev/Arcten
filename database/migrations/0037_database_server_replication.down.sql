DO $$ BEGIN
    IF EXISTS (
        SELECT 1 FROM database_server_replications
        WHERE status <> 'promoted'
    ) OR EXISTS (
        SELECT 1 FROM database_servers WHERE replication_role <> 'primary'
    ) THEN
        RAISE EXCEPTION 'Refusing to remove PostgreSQL replication metadata while a standby or promotion state exists';
    END IF;
END $$;

DROP TABLE database_server_replications;
ALTER TABLE database_servers DROP COLUMN replication_role;
