-- A discovered server belongs to a project only once it's imported, so discovery can't supply one.
ALTER TABLE external_server_bindings ALTER COLUMN project_id DROP NOT NULL;
