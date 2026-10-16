DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM service_schedule_backups WHERE storage_key IS NOT NULL OR status IN ('running', 'deleting'))
       OR EXISTS (SELECT 1 FROM service_schedule_restores WHERE status = 'pending') THEN
        RAISE EXCEPTION 'Cannot remove scheduled job backup support while off-node copies or active backup/restore operations exist. Remove copies and finish or cancel operations first.';
    END IF;
END $$;

DROP TABLE service_schedule_restores;
DROP TABLE service_schedule_backups;
