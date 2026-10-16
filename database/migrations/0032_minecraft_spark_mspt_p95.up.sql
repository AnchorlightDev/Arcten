ALTER TABLE minecraft_metrics
    ADD COLUMN mspt_p95 double precision CHECK (mspt_p95 IS NULL OR mspt_p95 BETWEEN 0 AND 360000);
