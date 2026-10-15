ALTER TABLE IF EXISTS services DROP CONSTRAINT IF EXISTS services_current_revision_fk;
DROP TABLE IF EXISTS domains, service_env_vars, operation_logs, deployments, service_revisions, services,
    github_webhook_deliveries, github_installations CASCADE;
