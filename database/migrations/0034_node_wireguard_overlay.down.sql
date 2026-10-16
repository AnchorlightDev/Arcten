DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM nodes WHERE wireguard_address IS NOT NULL) THEN
        RAISE EXCEPTION 'WireGuard overlay addresses are assigned. Reconcile the overlay and clear every node address before reverting migration 0034.';
    END IF;
END $$;

ALTER TABLE nodes DROP COLUMN wireguard_address;
