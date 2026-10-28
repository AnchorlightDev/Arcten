-- Tunnel domains reach the edge from cloudflared on the node, not from Cloudflare's public ranges.
-- The "Cloudflare proxy" switch (A record + Cloudflare-only origin allowlist) is for direct domains;
-- applied to a tunnel domain it fails on the existing CNAME and leaves an allowlist that blocks the tunnel.
UPDATE domains SET cloudflare_proxy_requested = false, origin_firewall_active = false, node_origin_firewall_active = false
 WHERE exposure = 'tunnel' AND (cloudflare_proxy_requested OR origin_firewall_active OR node_origin_firewall_active);
ALTER TABLE domains ADD CONSTRAINT domains_tunnel_not_proxied CHECK (exposure <> 'tunnel' OR NOT cloudflare_proxy_requested);
