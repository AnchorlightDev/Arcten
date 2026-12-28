-- How much of its reservation a workload has already written, as its node last reported.
-- That part is already missing from the node's free space, so it must not be subtracted again.
ALTER TABLE resource_reservations
    ADD COLUMN disk_used_bytes bigint CHECK (disk_used_bytes >= 0),
    ADD COLUMN disk_used_at    timestamptz;

-- Disk that a node's workloads may still write. Without a recent report the whole reservation counts.
-- For a workload being resized, pass it as resizing_owner: its reservation is left out, and what it
-- has used counts as free, so that the result can be compared with its whole new size.
CREATE FUNCTION node_unused_disk_reservations(target_node uuid, resizing_owner uuid DEFAULT NULL) RETURNS numeric
LANGUAGE sql STABLE AS $$
    SELECT coalesce(sum(CASE WHEN r.owner_id = resizing_owner THEN -r.used ELSE r.disk_bytes - r.used END), 0)
    FROM (
        SELECT owner_id, disk_bytes,
               CASE WHEN disk_used_at > now() - interval '5 minutes' THEN least(coalesce(disk_used_bytes, 0), disk_bytes) ELSE 0 END AS used
        FROM resource_reservations WHERE node_id = target_node
    ) r
$$;
