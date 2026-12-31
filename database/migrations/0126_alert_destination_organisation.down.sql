DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM alert_webhooks WHERE organization_id IS NOT NULL) THEN
        RAISE EXCEPTION 'Some alert destinations are for one organisation. Without this migration they would get every alert. Remove them first.';
    END IF;
END $$;
ALTER TABLE alert_webhooks DROP COLUMN alerts_from, DROP COLUMN organization_id;
