CREATE TABLE organization_alert_thresholds (
    organization_id uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
    minecraft_tps_min numeric(5, 2) NOT NULL DEFAULT 18.00 CHECK (minecraft_tps_min > 0 AND minecraft_tps_min <= 20),
    minecraft_mspt_mean_max numeric(7, 2) NOT NULL DEFAULT 50.00 CHECK (minecraft_mspt_mean_max > 0 AND minecraft_mspt_mean_max <= 10000),
    minecraft_mspt_p95_max numeric(7, 2) NOT NULL DEFAULT 50.00 CHECK (minecraft_mspt_p95_max > 0 AND minecraft_mspt_p95_max <= 10000),
    minecraft_minimum_samples integer NOT NULL DEFAULT 20 CHECK (minecraft_minimum_samples BETWEEN 3 AND 100),
    updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);
