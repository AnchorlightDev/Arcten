ALTER TABLE port_allocations
    ADD COLUMN pending_delete boolean NOT NULL DEFAULT false;

CREATE INDEX port_allocations_service_active
    ON port_allocations(owner_id, protocol, port)
    WHERE owner_type = 'service' AND NOT pending_delete;
