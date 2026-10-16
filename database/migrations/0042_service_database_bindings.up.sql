CREATE TABLE service_database_bindings (
    id                  uuid PRIMARY KEY,
    service_id          uuid NOT NULL REFERENCES services(id) ON DELETE CASCADE,
    env_key             text NOT NULL CHECK (env_key ~ '^[A-Za-z_][A-Za-z0-9_]{0,127}$'),
    database_id         uuid REFERENCES managed_databases(id) ON DELETE RESTRICT,
    enabled             boolean NOT NULL DEFAULT true,
    needs_redeploy      boolean NOT NULL DEFAULT true,
    redeploy_failed     boolean NOT NULL DEFAULT false,
    created_by          uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at          timestamptz NOT NULL DEFAULT now(),
    updated_at          timestamptz NOT NULL DEFAULT now(),
    UNIQUE (service_id, env_key),
    CHECK (enabled = (database_id IS NOT NULL))
);

CREATE INDEX service_database_bindings_pending
    ON service_database_bindings(updated_at, service_id) WHERE needs_redeploy AND NOT redeploy_failed;

ALTER TABLE deployments ADD COLUMN database_binding_update boolean NOT NULL DEFAULT false;
