ALTER TABLE services
    ADD COLUMN writable_layer_bytes bigint NOT NULL DEFAULT 2147483648 CHECK (writable_layer_bytes BETWEEN 268435456 AND 2199023255552),
    ADD COLUMN persistent_mount_path text,
    ADD COLUMN persistent_data_limit_bytes bigint,
    ADD COLUMN persistent_data_limit_inodes integer;

UPDATE services s SET writable_layer_bytes = r.disk_bytes
FROM resource_reservations r
WHERE r.owner_type = 'service' AND r.owner_id = s.id;

ALTER TABLE services
    ADD CONSTRAINT services_persistent_mount_path_check CHECK (
      persistent_mount_path IS NULL OR (
        kind IN ('web_application', 'background_worker')
        AND persistent_mount_path ~ '^/[A-Za-z0-9._/-]+$'
        AND persistent_mount_path <> '/'
        AND persistent_mount_path !~ '(^|/)\.\.?(/|$)'
        AND persistent_mount_path !~ '^/(proc|sys|dev|run|etc|usr|bin|sbin|lib|lib64)(/|$)'
      )
    ),
    ADD CONSTRAINT services_persistent_quota_check CHECK (
      (persistent_mount_path IS NULL AND persistent_data_limit_bytes IS NULL AND persistent_data_limit_inodes IS NULL)
      OR (persistent_mount_path IS NOT NULL AND persistent_data_limit_bytes IS NOT NULL
          AND persistent_data_limit_inodes IS NOT NULL
          AND persistent_data_limit_bytes BETWEEN 67108864 AND 1099511627776
          AND persistent_data_limit_inodes BETWEEN 1000 AND 10000000)
    );

UPDATE resource_reservations r SET disk_bytes = s.writable_layer_bytes + s.persistent_data_limit_bytes
FROM services s
WHERE r.owner_type = 'service' AND r.owner_id = s.id AND s.persistent_data_limit_bytes IS NOT NULL;
