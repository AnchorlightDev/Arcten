DROP TABLE email_notification_deliveries;
DELETE FROM notification_preferences WHERE category IN ('minecraft', 'uptime_down', 'provider', 'other');
ALTER TABLE notification_preferences DROP CONSTRAINT notification_preferences_category_check;
ALTER TABLE notification_preferences
    DROP COLUMN push_from,
    DROP COLUMN email_from,
    ADD CONSTRAINT notification_preferences_category_check CHECK (category IN (
        'service_down', 'service_unhealthy', 'node_offline',
        'cpu_threshold', 'memory_threshold', 'error_log_rate',
        'deployment_failed', 'deployment_succeeded',
        'database_unhealthy', 'incident_created', 'incident_resolved',
        'security_alert', 'backup_failed'
    ));
DROP INDEX alerts_dedupe_time;
ALTER TABLE alerts DROP COLUMN notify_channels, DROP COLUMN category;
