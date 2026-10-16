DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM managed_databases d JOIN database_servers s ON s.id = d.server_id
        WHERE s.mode = 'shared' AND d.deleted_at IS NULL
    ) THEN
        RAISE EXCEPTION 'Cannot revert shared database servers while shared instances exist. Export and migrate their data to dedicated instances first.';
    END IF;
END $$;

DROP INDEX IF EXISTS managed_databases_server;
ALTER TABLE managed_databases DROP COLUMN IF EXISTS server_id;
DROP TABLE IF EXISTS database_servers;
