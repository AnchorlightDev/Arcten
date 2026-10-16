DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM services WHERE persistent_mount_path IS NOT NULL) THEN
        RAISE EXCEPTION 'Cannot remove service persistent-volume metadata while customer data directories are configured. Back up and detach those volumes first.';
    END IF;
END $$;

UPDATE resource_reservations r SET disk_bytes = s.writable_layer_bytes
FROM services s
WHERE r.owner_type = 'service' AND r.owner_id = s.id;

ALTER TABLE services
    DROP CONSTRAINT services_persistent_mount_path_check,
    DROP CONSTRAINT services_persistent_quota_check,
    DROP COLUMN persistent_data_limit_inodes,
    DROP COLUMN persistent_data_limit_bytes,
    DROP COLUMN persistent_mount_path,
    DROP COLUMN writable_layer_bytes;
