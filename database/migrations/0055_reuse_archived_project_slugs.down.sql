DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM projects GROUP BY organization_id, slug HAVING count(*) > 1
    ) THEN
        RAISE EXCEPTION 'Cannot restore global project slug uniqueness while archived and active projects share a slug. Rename or remove duplicate project rows first.';
    END IF;
END $$;

DROP INDEX projects_active_slug;
ALTER TABLE projects ADD CONSTRAINT projects_organization_id_slug_key UNIQUE (organization_id, slug);
