ALTER TABLE service_failovers
  ADD COLUMN source_stop_operation_id uuid REFERENCES operations(id) ON DELETE SET NULL;

CREATE OR REPLACE FUNCTION reject_work_during_service_failover() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    service_uuid uuid;
BEGIN
    IF TG_TABLE_NAME = 'deployments' THEN
        service_uuid := NEW.service_id;
    ELSIF TG_TABLE_NAME = 'operations' THEN
        service_uuid := NULLIF(NEW.params->>'serviceId', '')::uuid;
    END IF;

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
        IF NEW.kind IN ('service.failover.stop', 'service.failover.start')
           AND NEW.params->>'failoverAttemptId' IS NOT NULL
           AND EXISTS (
               SELECT 1 FROM service_failovers f
               WHERE f.id::text = NEW.params->>'failoverAttemptId'
                 AND f.service_id = service_uuid AND f.source_node_id = NEW.node_id AND f.status = 'queued'
                 AND ((NEW.kind = 'service.failover.stop' AND f.stage = 'Stopping unhealthy source')
                   OR (NEW.kind = 'service.failover.start' AND f.stage = 'Restoring source after failed recovery'))
           ) THEN
            RETURN NEW;
        END IF;
        IF service_uuid IS NOT NULL AND EXISTS (
            SELECT 1 FROM service_failovers f WHERE f.service_id = service_uuid
                AND f.source_node_id = NEW.node_id AND f.status IN ('queued', 'deploying')
        ) THEN
            RAISE EXCEPTION 'service_failover_active' USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;
