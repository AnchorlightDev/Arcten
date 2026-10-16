DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM push_subscriptions) OR EXISTS (SELECT 1 FROM push_notification_deliveries) THEN
        RAISE EXCEPTION 'Cannot roll back browser push data while subscriptions or delivery history exist. Revoke subscriptions and clear delivery history first.';
    END IF;
END $$;
DROP TABLE push_notification_deliveries;
DROP TABLE push_subscriptions;
