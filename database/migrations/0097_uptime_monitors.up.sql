CREATE TABLE uptime_monitors (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    name            text NOT NULL,
    url             text NOT NULL,
    method          text NOT NULL DEFAULT 'GET' CHECK (method IN ('GET', 'HEAD', 'POST')),
    interval_seconds integer NOT NULL DEFAULT 60 CHECK (interval_seconds BETWEEN 15 AND 3600),
    timeout_seconds integer NOT NULL DEFAULT 10 CHECK (timeout_seconds BETWEEN 1 AND 60),
    expected_status integer NOT NULL DEFAULT 200 CHECK (expected_status BETWEEN 100 AND 599),
    enabled         boolean NOT NULL DEFAULT true,
    headers         jsonb NOT NULL DEFAULT '{}',
    last_checked_at timestamptz,
    last_status     text CHECK (last_status IN ('up', 'down', 'degraded')),
    last_latency_ms integer,
    last_error      text,
    consecutive_failures integer NOT NULL DEFAULT 0,
    created_by      uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX uptime_monitors_org ON uptime_monitors(organization_id);

CREATE TABLE uptime_checks (
    id              bigint GENERATED ALWAYS AS IDENTITY,
    monitor_id      uuid NOT NULL REFERENCES uptime_monitors(id) ON DELETE CASCADE,
    checked_at      timestamptz NOT NULL DEFAULT now(),
    status          text NOT NULL CHECK (status IN ('up', 'down', 'degraded')),
    latency_ms      integer,
    status_code     integer,
    error           text,
    PRIMARY KEY (id)
);

CREATE INDEX uptime_checks_monitor_time ON uptime_checks(monitor_id, checked_at DESC);

CREATE TABLE incidents (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    title           text NOT NULL,
    status          text NOT NULL DEFAULT 'investigating' CHECK (status IN ('investigating', 'identified', 'monitoring', 'resolved')),
    severity        text NOT NULL DEFAULT 'minor' CHECK (severity IN ('minor', 'major', 'critical')),
    message         text NOT NULL DEFAULT '',
    started_at      timestamptz NOT NULL DEFAULT now(),
    resolved_at     timestamptz,
    created_by      uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX incidents_org_time ON incidents(organization_id, started_at DESC);
