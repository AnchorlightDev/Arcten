DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM service_database_bindings) THEN
        RAISE EXCEPTION 'Refusing to remove service database bindings while bindings or tombstones exist';
    END IF;
END $$;

ALTER TABLE deployments DROP COLUMN database_binding_update;
DROP TABLE service_database_bindings;
