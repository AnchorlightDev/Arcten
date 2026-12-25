DELETE FROM external_server_bindings WHERE project_id IS NULL;
ALTER TABLE external_server_bindings ALTER COLUMN project_id SET NOT NULL;
