ALTER TABLE minecraft_metrics
    ADD COLUMN tps_1m double precision CHECK (tps_1m IS NULL OR tps_1m BETWEEN 0 AND 1000),
    ADD COLUMN mspt_mean double precision CHECK (mspt_mean IS NULL OR mspt_mean BETWEEN 0 AND 360000);
