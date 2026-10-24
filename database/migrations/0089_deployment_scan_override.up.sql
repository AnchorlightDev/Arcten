-- One-off override of a blocking image scan: this deployment logs the findings and deploys anyway.
-- The service's own policy is unchanged, so the next deployment is scanned and blocked as usual.
ALTER TABLE deployments ADD COLUMN scan_override boolean NOT NULL DEFAULT false;
