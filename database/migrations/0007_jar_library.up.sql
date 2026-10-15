-- Uploaded server/proxy jars, shared within an organisation.
CREATE TABLE minecraft_jars (
    id              uuid PRIMARY KEY,
    organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    name            text NOT NULL,
    kind            text NOT NULL CHECK (kind IN ('server', 'proxy')),
    mc_version      text NOT NULL,             -- Minecraft version it runs (servers) or proxy version; picks the Java image
    filename        text NOT NULL,
    sha256          text NOT NULL,
    size_bytes      bigint NOT NULL,
    content         bytea NOT NULL,
    uploaded_by     uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at      timestamptz NOT NULL DEFAULT now(),
    deleted_at      timestamptz
);
CREATE UNIQUE INDEX minecraft_jars_sha ON minecraft_jars(organization_id, sha256) WHERE deleted_at IS NULL;

ALTER TABLE minecraft_servers ADD COLUMN jar_id uuid REFERENCES minecraft_jars(id) ON DELETE RESTRICT;
