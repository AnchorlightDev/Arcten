ALTER TABLE minecraft_metrics
    ADD COLUMN mspt_min double precision CHECK (mspt_min IS NULL OR mspt_min BETWEEN 0 AND 360000),
    ADD COLUMN mspt_max double precision CHECK (mspt_max IS NULL OR mspt_max BETWEEN 0 AND 360000);
