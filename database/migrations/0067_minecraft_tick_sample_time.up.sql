-- Tick samples are collected less frequently than heartbeat CPU/player samples.
ALTER TABLE minecraft_metrics ADD COLUMN tick_sampled_at timestamptz;
CREATE INDEX minecraft_metrics_tick_sample_idx ON minecraft_metrics (server_id, tick_sampled_at DESC)
  WHERE tick_sampled_at IS NOT NULL;

-- The default minimum count must be feasible for one-minute Spark samples in a
-- five-minute alert window. Existing explicit organisation settings are kept.
ALTER TABLE organization_alert_thresholds ALTER COLUMN minecraft_minimum_samples SET DEFAULT 3;
