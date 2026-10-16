ALTER TABLE minecraft_metrics
    ADD COLUMN tps_5m double precision CHECK (tps_5m IS NULL OR tps_5m BETWEEN 0 AND 1000),
    ADD COLUMN tps_15m double precision CHECK (tps_15m IS NULL OR tps_15m BETWEEN 0 AND 1000);
