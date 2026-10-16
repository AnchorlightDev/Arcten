DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM service_registry_credentials) THEN
        RAISE EXCEPTION 'Cannot remove service registry credentials while encrypted credentials exist';
    END IF;
END $$;

DROP TABLE service_registry_credentials;
