CREATE TABLE service_schedules (
    id              uuid PRIMARY KEY,
    service_id      uuid NOT NULL REFERENCES services(id) ON DELETE CASCADE,
    name            text NOT NULL CHECK (length(name) BETWEEN 2 AND 80),
    cron            text NOT NULL CHECK (length(cron) BETWEEN 9 AND 100),
    command         text NOT NULL CHECK (length(command) BETWEEN 1 AND 1000),
    enabled         boolean NOT NULL DEFAULT true,
    timeout_seconds integer NOT NULL DEFAULT 600 CHECK (timeout_seconds BETWEEN 10 AND 3600),
    next_run_at     timestamptz NOT NULL,
    created_by      uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX service_schedules_name ON service_schedules(service_id, lower(name));
CREATE INDEX service_schedules_due ON service_schedules(next_run_at) WHERE enabled;

CREATE TABLE service_schedule_runs (
    id              uuid PRIMARY KEY,
    schedule_id     uuid NOT NULL REFERENCES service_schedules(id) ON DELETE CASCADE,
    service_id      uuid NOT NULL REFERENCES services(id) ON DELETE CASCADE,
    operation_id    uuid NOT NULL UNIQUE REFERENCES operations(id) ON DELETE RESTRICT,
    revision_id     uuid NOT NULL REFERENCES service_revisions(id) ON DELETE RESTRICT,
    status          text NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'timed_out')),
    started_at      timestamptz NOT NULL DEFAULT now(),
    finished_at     timestamptz,
    error           text
);
CREATE INDEX service_schedule_runs_history ON service_schedule_runs(schedule_id, started_at DESC);
CREATE UNIQUE INDEX service_schedule_one_active_run ON service_schedule_runs(service_id) WHERE status IN ('queued', 'running');
