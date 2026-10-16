ALTER TABLE alert_webhooks DROP CONSTRAINT alert_webhooks_channel_type_check;
ALTER TABLE alert_webhooks ADD CONSTRAINT alert_webhooks_channel_type_check CHECK (channel_type IN ('webhook', 'discord', 'email'));
