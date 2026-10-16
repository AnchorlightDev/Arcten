ALTER TABLE domains
    ADD COLUMN node_origin_firewall_active boolean NOT NULL DEFAULT false,
    ADD COLUMN node_origin_firewall_hash text;
