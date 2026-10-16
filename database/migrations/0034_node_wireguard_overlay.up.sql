ALTER TABLE nodes
    ADD COLUMN wireguard_address inet UNIQUE
        CHECK (
            wireguard_address IS NULL OR (
                family(wireguard_address) = 4
                AND masklen(wireguard_address) = 32
                AND (
                    wireguard_address <<= '10.0.0.0/8'::inet
                    OR wireguard_address <<= '172.16.0.0/12'::inet
                    OR wireguard_address <<= '192.168.0.0/16'::inet
                )
            )
        );
