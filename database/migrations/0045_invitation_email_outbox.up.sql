CREATE TABLE invitation_email_outbox (
    id              uuid PRIMARY KEY,
    invitation_id   uuid NOT NULL UNIQUE REFERENCES invitations(id) ON DELETE CASCADE,
    token_cipher    bytea,
    key_version     integer NOT NULL CHECK (key_version > 0),
    status          text NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'delivered', 'failed', 'cancelled', 'expired')),
    attempts        integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    expires_at      timestamptz NOT NULL,
    delivered_at    timestamptz,
    last_error      text,
    created_at      timestamptz NOT NULL DEFAULT now(),
    CHECK ((status = 'pending') = (token_cipher IS NOT NULL))
);

CREATE INDEX invitation_email_outbox_delivery
    ON invitation_email_outbox(next_attempt_at, created_at) WHERE status = 'pending';
