DROP INDEX IF EXISTS projects_one_default;
ALTER TABLE projects DROP COLUMN IF EXISTS is_default;
