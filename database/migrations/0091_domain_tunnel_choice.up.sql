-- Domains can be published through different Cloudflare Tunnels; remember which one.
ALTER TABLE domains ADD COLUMN tunnel_id text;
UPDATE domains SET tunnel_id = (SELECT value->>'tunnelId' FROM platform_settings WHERE key = 'cloudflare_tunnel')
WHERE exposure = 'tunnel' AND tunnel_id IS NULL;
