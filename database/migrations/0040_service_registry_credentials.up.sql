CREATE TABLE service_registry_credentials (
    service_id uuid PRIMARY KEY REFERENCES services(id) ON DELETE CASCADE,
    host text NOT NULL CHECK (host = lower(host)),
    username text NOT NULL,
    password_cipher bytea NOT NULL,
    key_version integer NOT NULL,
    updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);
