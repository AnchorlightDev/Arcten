DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM port_allocations WHERE owner_type = 'service') THEN
        RAISE EXCEPTION 'Cannot remove service port support while service port allocations exist';
    END IF;
END $$;

DROP INDEX IF EXISTS port_allocations_service_active;
ALTER TABLE port_allocations DROP COLUMN pending_delete;
