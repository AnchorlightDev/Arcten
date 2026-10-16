ALTER TABLE service_schedules
    DROP CONSTRAINT service_schedules_persistent_mount_path_check,
    DROP COLUMN persistent_mount_path;
