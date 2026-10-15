-- Lodestar migration 0010: managed SFTP credentials (spec §16).
--
-- Credentials belong to a Minecraft server (its storage root on the node). The
-- node's SFTP gateway is told the current credential set via the `sftp.sync`
-- operation; the plaintext password is shown once and only its SHA-256 is kept
-- (the control plane issues a high-entropy system password, so there is nothing
-- to brute-force and the agent needs no Argon2).

CREATE TABLE sftp_credentials (
    id               uuid PRIMARY KEY,
    organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    server_id        uuid NOT NULL REFERENCES minecraft_servers(id) ON DELETE CASCADE,
    label            text NOT NULL DEFAULT '',
    -- The SSH username. Unique across the platform so it never collides on a shared node.
    username         text NOT NULL UNIQUE CHECK (username ~ '^ls-[a-z0-9]{4,32}$'),
    password_sha256  text,                               -- hex SHA-256, or null for key-only
    public_keys      text[] NOT NULL DEFAULT '{}',
    read_only        boolean NOT NULL DEFAULT false,
    expires_at       timestamptz,
    last_used_at     timestamptz,
    created_by       uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at       timestamptz NOT NULL DEFAULT now(),
    revoked_at       timestamptz
);
CREATE INDEX sftp_credentials_server ON sftp_credentials(server_id) WHERE revoked_at IS NULL;
CREATE INDEX sftp_credentials_org ON sftp_credentials(organization_id);
