DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM service_failovers)
       OR EXISTS (SELECT 1 FROM services WHERE failover_enabled)
       OR EXISTS (SELECT 1 FROM nodes WHERE ingress_fenced)
       OR EXISTS (SELECT 1 FROM deployments WHERE trigger = 'failover') THEN
        RAISE EXCEPTION 'Disable and remove service failover policies, attestations, attempts, and deployments before reverting migration 0024.';
    END IF;
END $$;
DROP TRIGGER IF EXISTS deployments_reject_during_failover ON deployments;
DROP TRIGGER IF EXISTS operations_reject_source_during_failover ON operations;
DROP FUNCTION IF EXISTS reject_work_during_service_failover();
DROP TABLE IF EXISTS service_failovers;
ALTER TABLE deployments DROP CONSTRAINT deployments_trigger_check;
ALTER TABLE deployments ADD CONSTRAINT deployments_trigger_check CHECK (trigger IN ('manual', 'push', 'redeploy', 'rollback', 'config'));
ALTER TABLE services DROP COLUMN IF EXISTS failover_delay_minutes;
ALTER TABLE services DROP COLUMN IF EXISTS failover_enabled;
ALTER TABLE nodes DROP COLUMN IF EXISTS ingress_fenced;
ALTER TABLE nodes DROP COLUMN IF EXISTS ingress_fenced_source_ip;
