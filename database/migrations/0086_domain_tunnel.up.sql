-- How a domain reaches its service: direct (DNS A record to the ingress, Let's Encrypt)
-- or through a Cloudflare Tunnel (proxied CNAME + tunnel route that Arcten manages).
ALTER TABLE domains
  ADD COLUMN exposure text NOT NULL DEFAULT 'direct' CHECK (exposure IN ('direct', 'tunnel')),
  ADD COLUMN tunnel_dns_record_id text,
  ADD COLUMN tunnel_zone_id text;
