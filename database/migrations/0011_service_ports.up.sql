-- Lodestar migration 0011: user-managed additional ports (spec §17).
--
-- Extends the existing port_allocations table (which already reserves game and
-- service ports and enforces one owner per node/ip/port/protocol) with the
-- fields an additional port needs: a human label, the in-container port it maps
-- to, and whether it's exposed publicly. User ports use owner_type = 'mc_extra'.

ALTER TABLE port_allocations
    ADD COLUMN label          text    NOT NULL DEFAULT '',
    ADD COLUMN container_port integer CHECK (container_port BETWEEN 1 AND 65535),
    ADD COLUMN exposure       text    NOT NULL DEFAULT 'public' CHECK (exposure IN ('public', 'private'));

CREATE INDEX port_allocations_owner ON port_allocations(owner_type, owner_id);
