DELETE FROM resource_reservations WHERE owner_type = 'database' AND cpu_millis = 0 AND memory_bytes = 0;
UPDATE resource_reservations SET disk_bytes = 0 WHERE owner_type = 'database';
ALTER TABLE managed_databases DROP COLUMN disk_bytes;
-- Existing reservations intentionally retain their non-zero sizes on rollback.
