DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM alert_webhooks) OR EXISTS (SELECT 1 FROM alert_deliveries) THEN
        RAISE EXCEPTION 'Cannot remove notification channel configuration or delivery history. Remove channels and clear delivery history before reverting migration 0019.';
    END IF;
END $$;

DROP TABLE IF EXISTS alert_deliveries;
DROP TABLE IF EXISTS alert_webhooks;
