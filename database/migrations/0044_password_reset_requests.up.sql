CREATE TABLE password_reset_requests (
    id                  uuid PRIMARY KEY,
    user_id             uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash          bytea NOT NULL UNIQUE,
    token_cipher        bytea,
    key_version         integer NOT NULL CHECK (key_version > 0),
    status              text NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'delivered', 'failed', 'consumed', 'cancelled', 'expired')),
    attempts            integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    next_attempt_at     timestamptz NOT NULL DEFAULT now(),
    expires_at          timestamptz NOT NULL,
    delivered_at        timestamptz,
    last_error          text,
    created_at          timestamptz NOT NULL DEFAULT now(),
    CHECK ((status = 'pending') = (token_cipher IS NOT NULL))
);

CREATE INDEX password_reset_requests_delivery
    ON password_reset_requests(next_attempt_at, created_at) WHERE status = 'pending';
CREATE INDEX password_reset_requests_user
    ON password_reset_requests(user_id, created_at DESC);
