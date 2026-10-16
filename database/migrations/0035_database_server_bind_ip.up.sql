ALTER TABLE database_servers ADD COLUMN bind_ip inet
    CHECK (
        bind_ip IS NULL OR (
            family(bind_ip) = 4
            AND (
                bind_ip <<= '10.0.0.0/8'::inet
                OR bind_ip <<= '172.16.0.0/12'::inet
                OR bind_ip <<= '192.168.0.0/16'::inet
            )
        )
    );
