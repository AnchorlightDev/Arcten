DROP FUNCTION node_unused_disk_reservations(uuid, uuid);
ALTER TABLE resource_reservations DROP COLUMN disk_used_at, DROP COLUMN disk_used_bytes;
