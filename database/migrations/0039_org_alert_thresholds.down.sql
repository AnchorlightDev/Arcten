DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM organization_alert_thresholds) THEN
        RAISE EXCEPTION 'Cannot remove organisation alert thresholds while saved settings exist';
    END IF;
END $$;

DROP TABLE organization_alert_thresholds;
