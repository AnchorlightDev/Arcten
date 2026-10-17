-- Refuse rollback while volume-scoped credentials exist so credential records
-- are never silently deleted or reassigned to a scheduled workload.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM service_sftp_credentials WHERE schedule_id IS NULL) THEN
        RAISE EXCEPTION 'Cannot roll back service-volume SFTP while volume-scoped credentials exist';
    END IF;
END $$;
DROP INDEX IF EXISTS service_sftp_credentials_volume;
ALTER TABLE service_sftp_credentials ALTER COLUMN schedule_id SET NOT NULL;
