CREATE TABLE notification_preferences (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    category text NOT NULL CHECK (category IN (
        'service_down', 'service_unhealthy', 'node_offline',
        'cpu_threshold', 'memory_threshold', 'error_log_rate',
        'deployment_failed', 'deployment_succeeded',
        'database_unhealthy', 'incident_created', 'incident_resolved',
        'security_alert', 'backup_failed'
    )),
    email_enabled boolean NOT NULL DEFAULT true,
    push_enabled boolean NOT NULL DEFAULT true,
    in_app_enabled boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (user_id, organization_id, category)
);
CREATE INDEX notification_preferences_user ON notification_preferences(user_id, organization_id);
