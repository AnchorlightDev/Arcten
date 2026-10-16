ALTER TABLE service_schedules ADD CONSTRAINT service_schedules_id_service_unique UNIQUE (id, service_id);

CREATE TABLE service_sftp_credentials (
    id               uuid PRIMARY KEY,
    organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    service_id       uuid NOT NULL REFERENCES services(id) ON DELETE CASCADE,
    schedule_id      uuid NOT NULL,
    label            text NOT NULL DEFAULT '',
    username         text NOT NULL UNIQUE CHECK (username ~ '^ls-[a-z0-9]{4,32}$'),
    password_sha256  text,
    public_keys      text[] NOT NULL DEFAULT '{}',
    read_only        boolean NOT NULL DEFAULT false,
    expires_at       timestamptz,
    last_used_at     timestamptz,
    created_by       uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at       timestamptz NOT NULL DEFAULT now(),
    revoked_at       timestamptz,
    FOREIGN KEY (schedule_id, service_id) REFERENCES service_schedules(id, service_id) ON DELETE CASCADE
);

CREATE INDEX service_sftp_credentials_service ON service_sftp_credentials(service_id) WHERE revoked_at IS NULL;
CREATE INDEX service_sftp_credentials_schedule ON service_sftp_credentials(schedule_id) WHERE revoked_at IS NULL;
CREATE INDEX service_sftp_credentials_org ON service_sftp_credentials(organization_id);
