ALTER TABLE service_metrics
  ADD COLUMN health_check_ok boolean;

COMMENT ON COLUMN service_metrics.health_check_ok IS
  'Private Docker-network HTTP health probe result; NULL means this sample did not include a supported probe.';
