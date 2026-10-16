CREATE TABLE service_metrics (
    service_id        uuid NOT NULL REFERENCES services(id) ON DELETE CASCADE,
    revision          integer NOT NULL CHECK (revision > 0),
    sampled_at        timestamptz NOT NULL DEFAULT now(),
    cpu_percent       real NOT NULL CHECK (cpu_percent >= 0),
    memory_used_bytes bigint NOT NULL CHECK (memory_used_bytes >= 0),
    PRIMARY KEY (service_id, sampled_at)
);

CREATE INDEX service_metrics_recent ON service_metrics(service_id, sampled_at DESC);
CREATE INDEX service_metrics_sampled_at ON service_metrics(sampled_at);
