ALTER TABLE domains
    ADD COLUMN cloudflare_proxy_requested boolean NOT NULL DEFAULT false,
    ADD COLUMN origin_firewall_active boolean NOT NULL DEFAULT false;
