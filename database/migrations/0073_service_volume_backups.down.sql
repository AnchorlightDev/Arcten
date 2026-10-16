DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM service_volume_backups WHERE storage_key IS NOT NULL OR status IN ('running', 'deleting'))
       OR EXISTS (SELECT 1 FROM service_volume_restores WHERE status = 'pending') THEN
        RAISE EXCEPTION 'Cannot remove service-volume backup support while off-node copies or active backup/restore operations exist. Remove copies and finish operations first.';
    END IF;
END $$;

DROP TABLE service_volume_restores;
DROP TABLE service_volume_backups;
