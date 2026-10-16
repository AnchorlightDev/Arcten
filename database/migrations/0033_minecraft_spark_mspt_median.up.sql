ALTER TABLE minecraft_metrics
    ADD COLUMN mspt_median double precision CHECK (mspt_median IS NULL OR mspt_median BETWEEN 0 AND 360000);
