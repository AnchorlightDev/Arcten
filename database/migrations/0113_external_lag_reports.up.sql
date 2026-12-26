-- Lag that the Arcten plugin noticed on servers at a hosting provider, and what caused it.
CREATE TABLE external_lag_reports (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    binding_id      uuid NOT NULL REFERENCES external_server_bindings(id) ON DELETE CASCADE,
    -- The plugin's name for it, which is also the name of its files on the server.
    report_key      text NOT NULL,
    kind            text NOT NULL CHECK (kind IN ('freeze', 'slow', 'asked')),
    happened_at     timestamptz NOT NULL,
    worst_ms        double precision NOT NULL,
    average_ms      double precision NOT NULL,
    players_online  integer NOT NULL,
    entities        integer NOT NULL,
    -- Whether spark's profile was saved next to it.
    has_profile     boolean NOT NULL,
    headline        text NOT NULL,
    -- The whole diagnosis, see packages/core/src/lag-report.ts.
    diagnosis       jsonb NOT NULL,
    created_at      timestamptz NOT NULL DEFAULT now(),
    UNIQUE (binding_id, report_key)
);
CREATE INDEX external_lag_reports_recent ON external_lag_reports(binding_id, happened_at DESC);
