CREATE TABLE alert_rules (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    name            text NOT NULL,
    enabled         boolean NOT NULL DEFAULT true,
    condition_type  text NOT NULL CHECK (condition_type IN (
        'service_down', 'service_unhealthy', 'node_offline',
        'cpu_threshold', 'memory_threshold',
        'error_log_rate', 'deployment_failed',
        'database_unhealthy', 'minecraft_tps_low'
    )),
    target_type     text NOT NULL CHECK (target_type IN ('service', 'node', 'database', 'minecraft_server', 'all')),
    target_id       uuid,
    threshold       jsonb NOT NULL DEFAULT '{}',
    severity        text NOT NULL DEFAULT 'warning' CHECK (severity IN ('info', 'warning', 'critical')),
    cooldown_minutes integer NOT NULL DEFAULT 15 CHECK (cooldown_minutes BETWEEN 1 AND 1440),
    notify_channels uuid[] NOT NULL DEFAULT '{}',
    last_triggered_at timestamptz,
    created_by      uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX alert_rules_org ON alert_rules(organization_id);
CREATE INDEX alert_rules_enabled ON alert_rules(organization_id) WHERE enabled = true;
