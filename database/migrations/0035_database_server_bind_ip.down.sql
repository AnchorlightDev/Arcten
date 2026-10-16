DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM database_servers WHERE bind_ip IS NOT NULL) THEN
        RAISE EXCEPTION 'Database server bind addresses are configured. Clear them before reverting migration 0035.';
    END IF;
END $$;

ALTER TABLE database_servers DROP COLUMN bind_ip;
