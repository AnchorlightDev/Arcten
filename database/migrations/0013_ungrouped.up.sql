-- Lodestar migration 0013: an "Ungrouped" default project per organisation, so
-- services, Minecraft servers and networks can be created without first making a
-- project. It's a real project underneath (keeping RBAC, slugs and listing
-- intact) but is hidden from the Projects list and labelled "Ungrouped".

ALTER TABLE projects ADD COLUMN is_default boolean NOT NULL DEFAULT false;

-- At most one default project per organisation.
CREATE UNIQUE INDEX projects_one_default ON projects(organization_id) WHERE is_default AND archived_at IS NULL;
