-- 'block' (default) stops a deploy on fixable critical vulnerabilities or critical image
-- misconfigurations; 'warn' logs them and deploys anyway. Embedded secrets always block.
ALTER TABLE services ADD COLUMN image_scan_policy text NOT NULL DEFAULT 'block' CHECK (image_scan_policy IN ('block', 'warn'));
