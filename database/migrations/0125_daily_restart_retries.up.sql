-- Which try of a day's daily restart this is. One that failed is tried again after a while (see packages/core/src/restart-retries.ts).
ALTER TABLE external_server_restarts ADD COLUMN attempt int NOT NULL DEFAULT 1;
