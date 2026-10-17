-- Scheduled auto-update: periodically check a service's branch for a new commit and deploy it.
-- Works for plain Git URLs (no webhook) as well as GitHub App sources.
ALTER TABLE services
    ADD COLUMN auto_update_interval_minutes integer CHECK (auto_update_interval_minutes IS NULL OR auto_update_interval_minutes BETWEEN 5 AND 10080),
    ADD COLUMN auto_update_checked_at timestamptz,
    ADD COLUMN auto_update_last_error text;

CREATE INDEX services_auto_update_due_idx ON services (auto_update_checked_at)
    WHERE auto_update_interval_minutes IS NOT NULL AND deleted_at IS NULL;

ALTER TABLE deployments DROP CONSTRAINT deployments_trigger_check;
ALTER TABLE deployments ADD CONSTRAINT deployments_trigger_check CHECK (trigger IN ('manual', 'push', 'redeploy', 'rollback', 'config', 'failover', 'schedule'));
