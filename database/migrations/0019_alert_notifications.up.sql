-- Encrypted outbound webhook channels and a durable alert delivery outbox.
CREATE TABLE alert_webhooks (
    id           uuid PRIMARY KEY,
    name         text NOT NULL,
    channel_type text NOT NULL DEFAULT 'webhook' CHECK (channel_type IN ('webhook', 'discord')),
    url_cipher   bytea NOT NULL,
    signing_cipher bytea NOT NULL,
    key_version  integer NOT NULL,
    enabled      boolean NOT NULL DEFAULT true,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE alert_deliveries (
    id                uuid PRIMARY KEY,
    webhook_id        uuid NOT NULL REFERENCES alert_webhooks(id) ON DELETE CASCADE,
    alert_id          uuid REFERENCES alerts(id) ON DELETE SET NULL,
    event_id          text NOT NULL,
    event             text NOT NULL CHECK (event IN ('alert.firing', 'alert.resolved', 'alert.test')),
    payload            jsonb NOT NULL,
    status             text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'failed')),
    attempts           integer NOT NULL DEFAULT 0,
    next_attempt_at    timestamptz NOT NULL DEFAULT now(),
    last_error         text,
    created_at         timestamptz NOT NULL DEFAULT now(),
    delivered_at       timestamptz,
    UNIQUE (webhook_id, event_id)
);
CREATE INDEX alert_deliveries_due ON alert_deliveries(next_attempt_at, created_at) WHERE status = 'pending';
