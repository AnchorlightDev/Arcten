-- Give existing workloads non-zero storage reservations so placement can keep
-- new work away from nodes whose remaining disk is already allocated.
ALTER TABLE managed_databases
    ADD COLUMN disk_bytes bigint NOT NULL DEFAULT 5368709120 CHECK (disk_bytes >= 0);

UPDATE minecraft_servers SET disk_bytes = 10737418240 WHERE disk_bytes = 0;
UPDATE resource_reservations SET disk_bytes = CASE owner_type
    WHEN 'service' THEN 2147483648
    WHEN 'minecraft_server' THEN 10737418240
    WHEN 'database_server' THEN 1073741824
    WHEN 'scheduled_job' THEN 1073741824
    ELSE disk_bytes
END
WHERE disk_bytes = 0 AND owner_type IN ('service', 'minecraft_server', 'database_server', 'scheduled_job');

-- Each shared database instance consumes part of the shared server's persistent
-- volume; record that allocation independently so placement and deletion can
-- account for it accurately.
INSERT INTO resource_reservations (id, node_id, owner_type, owner_id, cpu_millis, memory_bytes, disk_bytes)
SELECT gen_random_uuid(), d.node_id, 'database', d.id, 0, 0, d.disk_bytes
FROM managed_databases d
WHERE d.node_id IS NOT NULL AND d.deleted_at IS NULL
ON CONFLICT (owner_type, owner_id) DO NOTHING;

UPDATE resource_reservations r SET disk_bytes = d.disk_bytes
FROM managed_databases d
WHERE r.owner_type = 'database' AND r.owner_id = d.id AND r.disk_bytes = 0;
