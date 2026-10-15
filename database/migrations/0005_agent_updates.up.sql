-- Agent auto-updates: signed releases, channels, staged rollouts.
ALTER TABLE nodes
    ADD COLUMN update_channel text NOT NULL DEFAULT 'stable' CHECK (update_channel IN ('stable', 'beta')),
    ADD COLUMN update_hold    boolean NOT NULL DEFAULT false;   -- keep this node on its current agent version

CREATE TABLE agent_releases (
    id              uuid PRIMARY KEY,
    version         text NOT NULL UNIQUE,
    channel         text NOT NULL CHECK (channel IN ('stable', 'beta')),
    manifest_raw    text NOT NULL,          -- the exact signed bytes
    signature       text NOT NULL,          -- base64 Ed25519 over manifest_raw
    key_id          text NOT NULL,
    notes           text,
    published_by    uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at      timestamptz NOT NULL DEFAULT now(),
    withdrawn_at    timestamptz
);

CREATE TABLE agent_release_files (
    release_id      uuid NOT NULL REFERENCES agent_releases(id) ON DELETE CASCADE,
    name            text NOT NULL,
    sha256          text NOT NULL,
    size_bytes      integer NOT NULL,
    content         bytea NOT NULL,
    PRIMARY KEY (release_id, name)
);

CREATE TABLE agent_rollouts (
    id              uuid PRIMARY KEY,
    release_id      uuid NOT NULL REFERENCES agent_releases(id) ON DELETE CASCADE,
    status          text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'paused', 'completed', 'cancelled', 'superseded')),
    paused_reason   text,
    batch_percent   integer NOT NULL DEFAULT 25 CHECK (batch_percent BETWEEN 1 AND 100),
    created_by      uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    finished_at     timestamptz
);
CREATE INDEX agent_rollouts_active ON agent_rollouts(status) WHERE status IN ('running', 'paused');

CREATE TABLE agent_rollout_nodes (
    rollout_id      uuid NOT NULL REFERENCES agent_rollouts(id) ON DELETE CASCADE,
    node_id         uuid NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    position        integer NOT NULL,
    state           text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'updating', 'verifying', 'succeeded', 'failed', 'skipped')),
    from_version    text,
    operation_id    uuid REFERENCES operations(id) ON DELETE SET NULL,
    error           text,
    started_at      timestamptz,
    finished_at     timestamptz,
    PRIMARY KEY (rollout_id, node_id)
);

INSERT INTO platform_settings (key, value) VALUES
  ('updates', '{"trustedKeys":[],"autoRollout":true,"batchPercent":25,"verifyTimeoutSeconds":180}')
ON CONFLICT (key) DO NOTHING;
