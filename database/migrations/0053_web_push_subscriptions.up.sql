CREATE TABLE push_subscriptions (
    id              uuid PRIMARY KEY,
    user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    endpoint_hash   bytea NOT NULL UNIQUE,
    endpoint_cipher bytea NOT NULL,
    key_version     integer NOT NULL,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX push_subscriptions_user ON push_subscriptions(user_id);

CREATE TABLE push_notification_deliveries (
    user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    alert_id      uuid NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
    event         text NOT NULL CHECK (event IN ('alert.firing', 'alert.resolved')),
    status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'failed')),
    attempts      integer NOT NULL DEFAULT 0,
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    last_error    text,
    created_at    timestamptz NOT NULL DEFAULT now(),
    delivered_at  timestamptz,
    PRIMARY KEY (user_id, alert_id, event)
);
CREATE INDEX push_notification_deliveries_due ON push_notification_deliveries(next_attempt_at)
    WHERE status = 'pending';
