-- Control-plane self-update. The panel detects new commits on the update branch; an administrator
-- schedules a run; a host-side updater (systemd timer, outside the containers) claims the run with
-- its own token, deploys that exact commit with the health-gated upgrade script, and reports back.
CREATE TABLE platform_update_runs (
    id              uuid PRIMARY KEY,
    branch          text NOT NULL,
    commit_sha      text NOT NULL CHECK (commit_sha ~ '^[0-9a-f]{40}$'),
    commit_message  text,
    scheduled_for   timestamptz NOT NULL DEFAULT now(),
    status          text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'running', 'succeeded', 'failed', 'cancelled')),
    roll_out_agents boolean NOT NULL DEFAULT true,
    agent_rollout_id uuid,
    requested_by    uuid REFERENCES users(id) ON DELETE SET NULL,
    updater_host    text,
    log_tail        text,
    error           text,
    created_at      timestamptz NOT NULL DEFAULT now(),
    started_at      timestamptz,
    finished_at     timestamptz
);

-- At most one run in flight or waiting at a time.
CREATE UNIQUE INDEX platform_update_runs_one_active ON platform_update_runs ((true)) WHERE status IN ('scheduled', 'running');
CREATE INDEX platform_update_runs_recent ON platform_update_runs (created_at DESC);
