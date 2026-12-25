DROP INDEX IF EXISTS services_env_redeploy;
ALTER TABLE services DROP COLUMN env_redeploy_by, DROP COLUMN env_redeploy, DROP COLUMN env_changed_at;
