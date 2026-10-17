-- Allow service-level SFTP credentials to target the isolated persistent volume
-- (schedule_id NULL). The composite schedule FK remains enforced for job roots.
ALTER TABLE service_sftp_credentials ALTER COLUMN schedule_id DROP NOT NULL;
CREATE INDEX service_sftp_credentials_volume ON service_sftp_credentials(service_id)
    WHERE schedule_id IS NULL AND revoked_at IS NULL;
