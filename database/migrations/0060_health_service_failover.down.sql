DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM service_failovers WHERE status IN ('queued', 'deploying')
      AND (source_stop_operation_id IS NOT NULL OR stage IN ('Stopping unhealthy source', 'Restoring source after failed recovery'))) THEN
    RAISE EXCEPTION 'Wait for health-triggered service failovers to finish before reverting migration 0060.';
  END IF;
END $$;

ALTER TABLE service_failovers DROP COLUMN source_stop_operation_id;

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
        IF service_uuid IS NOT NULL AND EXISTS (
            SELECT 1 FROM service_failovers f WHERE f.service_id = service_uuid
                AND f.source_node_id = NEW.node_id AND f.status IN ('queued', 'deploying')
        ) THEN
            RAISE EXCEPTION 'service_failover_active' USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;
