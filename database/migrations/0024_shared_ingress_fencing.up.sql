ALTER TABLE nodes ADD COLUMN ingress_fenced boolean NOT NULL DEFAULT false;
ALTER TABLE nodes ADD COLUMN ingress_fenced_source_ip inet;
ALTER TABLE services ADD COLUMN failover_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE services ADD COLUMN failover_delay_minutes integer NOT NULL DEFAULT 2 CHECK (failover_delay_minutes BETWEEN 1 AND 60);
ALTER TABLE deployments DROP CONSTRAINT deployments_trigger_check;
ALTER TABLE deployments ADD CONSTRAINT deployments_trigger_check CHECK (trigger IN ('manual', 'push', 'redeploy', 'rollback', 'config', 'failover'));

CREATE TABLE service_failovers (
    id              uuid PRIMARY KEY,
    service_id      uuid NOT NULL REFERENCES services(id) ON DELETE CASCADE,
    source_node_id  uuid REFERENCES nodes(id) ON DELETE SET NULL,
    target_node_id  uuid REFERENCES nodes(id) ON DELETE SET NULL,
    revision_id     uuid REFERENCES service_revisions(id) ON DELETE SET NULL,
    deployment_id   uuid REFERENCES deployments(id) ON DELETE SET NULL,
    status          text NOT NULL CHECK (status IN ('queued', 'deploying', 'succeeded', 'failed', 'needs_operator')),
    stage           text NOT NULL,
    error           text,
    retry_requested boolean NOT NULL DEFAULT false,
    started_at      timestamptz NOT NULL DEFAULT now(),
    finished_at     timestamptz
);
CREATE INDEX service_failovers_history ON service_failovers(service_id, started_at DESC);
CREATE UNIQUE INDEX service_failovers_one_active ON service_failovers(service_id) WHERE status IN ('queued', 'deploying');

CREATE FUNCTION reject_work_during_service_failover() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    service_uuid uuid;
BEGIN
    IF TG_TABLE_NAME = 'deployments' THEN
        service_uuid := NEW.service_id;
    ELSIF TG_TABLE_NAME = 'operations' THEN
        service_uuid := NULLIF(NEW.params->>'serviceId', '')::uuid;
    END IF;

    -- Serialize work creation against the worker's service-row lock and
    -- failover-record insert, closing the check/insert race for both tables.
    IF service_uuid IS NOT NULL THEN
        PERFORM 1 FROM services WHERE id = service_uuid FOR UPDATE;
    END IF;

    IF TG_TABLE_NAME = 'deployments' THEN
        IF NEW.trigger <> 'failover' AND EXISTS (
            SELECT 1 FROM service_failovers f WHERE f.service_id = service_uuid AND f.status IN ('queued', 'deploying')
        ) THEN
            RAISE EXCEPTION 'service_failover_active' USING ERRCODE = '23514';
        END IF;
    ELSIF TG_TABLE_NAME = 'operations' THEN
        IF service_uuid IS NOT NULL AND EXISTS (
            SELECT 1 FROM service_failovers f WHERE f.service_id = service_uuid
                AND f.source_node_id = NEW.node_id AND f.status IN ('queued', 'deploying')
        ) THEN
            RAISE EXCEPTION 'service_failover_active' USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER deployments_reject_during_failover BEFORE INSERT ON deployments
    FOR EACH ROW EXECUTE FUNCTION reject_work_during_service_failover();
CREATE TRIGGER operations_reject_source_during_failover BEFORE INSERT ON operations
    FOR EACH ROW EXECUTE FUNCTION reject_work_during_service_failover();
