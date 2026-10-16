DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM alert_webhooks WHERE channel_type = 'email') THEN
        RAISE EXCEPTION 'Remove email notification channels before reverting migration 0023.';
    END IF;
END $$;
ALTER TABLE alert_webhooks DROP CONSTRAINT alert_webhooks_channel_type_check;
ALTER TABLE alert_webhooks ADD CONSTRAINT alert_webhooks_channel_type_check CHECK (channel_type IN ('webhook', 'discord'));
