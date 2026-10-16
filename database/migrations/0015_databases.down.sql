DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM managed_databases) THEN
        RAISE EXCEPTION 'Cannot remove managed database metadata while database instances exist. Export and remove the instances through Lodestar first.';
    END IF;
END $$;

DROP TABLE IF EXISTS managed_databases;
