ALTER TABLE services
    DROP COLUMN IF EXISTS builder,
    DROP COLUMN IF EXISTS build_command,
    DROP COLUMN IF EXISTS output_dir,
    DROP COLUMN IF EXISTS runtime_version;
