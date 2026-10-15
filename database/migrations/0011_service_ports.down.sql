DROP INDEX IF EXISTS port_allocations_owner;
ALTER TABLE port_allocations
    DROP COLUMN IF EXISTS label,
    DROP COLUMN IF EXISTS container_port,
    DROP COLUMN IF EXISTS exposure;
