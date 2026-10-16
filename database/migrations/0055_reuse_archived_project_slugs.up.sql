ALTER TABLE projects DROP CONSTRAINT projects_organization_id_slug_key;
CREATE UNIQUE INDEX projects_active_slug ON projects(organization_id, slug)
    WHERE archived_at IS NULL;
