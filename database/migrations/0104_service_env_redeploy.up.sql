-- Environment variable changes redeploy a running service by themselves.
ALTER TABLE services
    -- Last change to any variable, including removals, which leave no row in service_env_vars.
    ADD COLUMN env_changed_at timestamptz,
    -- Redeploy still to be queued: 'runtime' reuses the image, 'build' rebuilds the running commit.
    ADD COLUMN env_redeploy text CHECK (env_redeploy IN ('runtime', 'build')),
    ADD COLUMN env_redeploy_by uuid REFERENCES users(id) ON DELETE SET NULL;
CREATE INDEX services_env_redeploy ON services(id) WHERE env_redeploy IS NOT NULL;
