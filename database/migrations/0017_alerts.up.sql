-- Lodestar migration 0017: alerts (spec §2 observability, Milestone 5).
--
-- The worker evaluates conditions (offline nodes, failed/unhealthy workloads) and
-- upserts an alert per condition, keyed by a dedupe key so an ongoing problem is
-- one alert. When the condition clears, the alert auto-resolves. Node alerts are
-- platform-wide (organization_id NULL).

CREATE TABLE alerts (
    id               uuid PRIMARY KEY,
    organization_id  uuid REFERENCES organizations(id) ON DELETE CASCADE,
    kind             text NOT NULL,
    severity         text NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
    target_type      text NOT NULL,
    target_id        uuid NOT NULL,
    target_label     text NOT NULL,
    message          text NOT NULL,
    dedupe_key       text NOT NULL,
    status           text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'acknowledged', 'resolved')),
    first_seen_at    timestamptz NOT NULL DEFAULT now(),
    last_seen_at     timestamptz NOT NULL DEFAULT now(),
    acknowledged_at  timestamptz,
    acknowledged_by  uuid REFERENCES users(id) ON DELETE SET NULL,
    resolved_at      timestamptz
);
-- One open alert per condition.
CREATE UNIQUE INDEX alerts_active_dedupe ON alerts(dedupe_key) WHERE status <> 'resolved';
CREATE INDEX alerts_org_status ON alerts(organization_id, status, last_seen_at DESC);
