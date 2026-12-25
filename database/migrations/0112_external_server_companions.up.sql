-- Servers at a hosting provider on which Arcten keeps its own plugin, and spark, installed.
CREATE TABLE external_server_companions (
    binding_id   uuid PRIMARY KEY REFERENCES external_server_bindings(id) ON DELETE CASCADE,
    enabled_by   uuid REFERENCES users(id) ON DELETE SET NULL,
    enabled_at   timestamptz NOT NULL DEFAULT now(),
    -- The plugin's status file is read again after this.
    poll_after   timestamptz NOT NULL DEFAULT now(),
    polled_at    timestamptz,
    -- Whether that last look found the plugin running.
    running      boolean NOT NULL DEFAULT false,
    -- What the plugin last wrote, and when it wrote it.
    reported_at  timestamptz,
    version      text,
    spark        text CHECK (spark IN ('included', 'plugin', 'missing')),
    tps          double precision,
    mspt         double precision,
    error        text
);
CREATE INDEX external_server_companions_due ON external_server_companions(poll_after);

-- How players were first told of a restart. The rest of its countdown goes the same way.
ALTER TABLE external_server_restarts ADD COLUMN warning_kind text;
