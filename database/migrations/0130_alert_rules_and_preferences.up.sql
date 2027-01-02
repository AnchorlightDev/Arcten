-- Which of a person's notification preferences an alert falls under. Kinds without a category of their own are
-- "other". Rules that people make raise kinds that start with rule_.
ALTER TABLE alerts ADD COLUMN category text NOT NULL GENERATED ALWAYS AS (
    CASE
        WHEN kind = 'service_down' AND message LIKE '% is unhealthy' THEN 'service_unhealthy'
        WHEN kind IN ('service_down', 'service_failover_failed', 'rule_service_down') THEN 'service_down'
        WHEN kind = 'rule_service_unhealthy' THEN 'service_unhealthy'
        WHEN kind IN ('deployment_failed', 'database_binding_redeploy_failed', 'rule_deployment_failed') THEN 'deployment_failed'
        WHEN kind IN ('node_cpu_high', 'service_resource_pressure', 'rule_cpu_threshold') THEN 'cpu_threshold'
        WHEN kind IN ('node_memory_high', 'rule_memory_threshold') THEN 'memory_threshold'
        WHEN kind = 'rule_error_log_rate' THEN 'error_log_rate'
        WHEN kind IN ('database_down', 'database_replication_degraded', 'database_retired_primary_unstopped', 'rule_database_unhealthy') THEN 'database_unhealthy'
        WHEN kind IN ('database_backup_failed', 'scheduled_data_backup_failed', 'service_volume_backup_failed', 'service_volume_backup_stale',
                      'minecraft_backup_failed', 'service_volume_restore_failed', 'scheduled_data_restore_failed') THEN 'backup_failed'
        WHEN kind IN ('minecraft_down', 'minecraft_tick_performance', 'minecraft_data_quota_pressure', 'server_lag', 'server_restart_failed', 'server_update_failed',
                      'plugin_update_failed', 'plugin_update_broken', 'scheduled_command_failed', 'rule_minecraft_tps_low') THEN 'minecraft'
        WHEN kind = 'uptime_down' THEN 'uptime_down'
        WHEN kind IN ('provider_signed_out', 'provider_unreachable') THEN 'provider'
        WHEN kind IN ('plugin_malware', 'file_malware', 'node_tcp_syn_received_high') THEN 'security_alert'
        WHEN kind IN ('node_offline', 'rule_node_offline') THEN 'node_offline'
        ELSE 'other'
    END) STORED;

-- The only destinations an alert goes to. Empty means all of them.
ALTER TABLE alerts ADD COLUMN notify_channels uuid[] NOT NULL DEFAULT '{}';
-- For a rule's cooldown: when it last raised an alert about the same thing.
CREATE INDEX alerts_dedupe_time ON alerts(dedupe_key, first_seen_at DESC);

ALTER TABLE notification_preferences DROP CONSTRAINT notification_preferences_category_check;
ALTER TABLE notification_preferences
    ADD CONSTRAINT notification_preferences_category_check CHECK (category IN (
        'service_down', 'service_unhealthy', 'node_offline',
        'cpu_threshold', 'memory_threshold', 'error_log_rate',
        'deployment_failed', 'deployment_succeeded',
        'database_unhealthy', 'incident_created', 'incident_resolved',
        'security_alert', 'backup_failed', 'minecraft', 'uptime_down', 'provider', 'other'
    )),
    -- Only alerts that began after these are sent, so that turning something on doesn't send old ones.
    ADD COLUMN email_from timestamptz NOT NULL DEFAULT now(),
    ADD COLUMN push_from timestamptz;

-- Alerts emailed to a person because of their own preferences.
CREATE TABLE email_notification_deliveries (
    user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    alert_id        uuid NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
    event           text NOT NULL CHECK (event IN ('alert.firing', 'alert.resolved')),
    -- "skipped": the person may not see what the alert is about.
    status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'failed', 'skipped')),
    attempts        integer NOT NULL DEFAULT 0,
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    last_error      text,
    created_at      timestamptz NOT NULL DEFAULT now(),
    delivered_at    timestamptz,
    PRIMARY KEY (user_id, alert_id, event)
);
CREATE INDEX email_notification_deliveries_due ON email_notification_deliveries(next_attempt_at) WHERE status = 'pending';
