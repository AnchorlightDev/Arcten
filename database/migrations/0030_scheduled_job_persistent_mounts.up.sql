ALTER TABLE service_schedules
    ADD COLUMN persistent_mount_path text,
    ADD CONSTRAINT service_schedules_persistent_mount_path_check CHECK (
        persistent_mount_path IS NULL OR (
            persistent_mount_path ~ '^/[A-Za-z0-9._/-]+$'
            AND persistent_mount_path <> '/'
            AND persistent_mount_path !~ '(^|/)\.\.?(/|$)'
            AND persistent_mount_path !~ '^/(proc|sys|dev|run|etc|usr|bin|sbin|lib|lib64)(/|$)'
        )
    );
