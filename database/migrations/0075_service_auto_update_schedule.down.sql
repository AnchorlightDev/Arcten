DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM deployments WHERE trigger = 'schedule') THEN
        RAISE EXCEPTION 'Cannot remove scheduled auto-update while scheduled deployments exist.';
    END IF;
END $$;

ALTER TABLE deployments DROP CONSTRAINT deployments_trigger_check;
ALTER TABLE deployments ADD CONSTRAINT deployments_trigger_check CHECK (trigger IN ('manual', 'push', 'redeploy', 'rollback', 'config', 'failover'));
DROP INDEX services_auto_update_due_idx;
ALTER TABLE services DROP COLUMN auto_update_interval_minutes, DROP COLUMN auto_update_checked_at, DROP COLUMN auto_update_last_error;
