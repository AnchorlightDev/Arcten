ALTER TABLE organization_alert_thresholds ALTER COLUMN minecraft_minimum_samples SET DEFAULT 20;
DROP INDEX IF EXISTS minecraft_metrics_tick_sample_idx;
ALTER TABLE minecraft_metrics DROP COLUMN tick_sampled_at;
