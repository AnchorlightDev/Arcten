-- Centralized log storage for services. Agents push log batches; the control
-- plane stores and indexes them for search and retention.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE service_logs (
    id              bigint GENERATED ALWAYS AS IDENTITY,
    organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    service_id      uuid NOT NULL REFERENCES services(id) ON DELETE CASCADE,
    node_id         uuid REFERENCES nodes(id) ON DELETE SET NULL,
    revision_id     uuid REFERENCES service_revisions(id) ON DELETE SET NULL,
    occurred_at     timestamptz NOT NULL DEFAULT now(),
    stream          text NOT NULL DEFAULT 'stdout' CHECK (stream IN ('stdout', 'stderr')),
    level           text NOT NULL DEFAULT 'info' CHECK (level IN ('debug', 'info', 'warn', 'error', 'fatal')),
    message         text NOT NULL,
    metadata        jsonb,
    PRIMARY KEY (id)
);
CREATE INDEX service_logs_service_time ON service_logs(service_id, occurred_at DESC);
CREATE INDEX service_logs_org_time ON service_logs(organization_id, occurred_at DESC);
CREATE INDEX service_logs_level ON service_logs(service_id, level, occurred_at DESC);
CREATE INDEX service_logs_message_trgm ON service_logs USING gin (message gin_trgm_ops);

-- Log retention settings per organisation.
CREATE TABLE log_retention_policies (
    organization_id uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
    retention_days  integer NOT NULL DEFAULT 30 CHECK (retention_days BETWEEN 1 AND 365),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    updated_by      uuid REFERENCES users(id) ON DELETE SET NULL
);
