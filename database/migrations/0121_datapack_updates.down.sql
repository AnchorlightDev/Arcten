-- Without the column they would be taken for plugins.
DELETE FROM external_plugin_previous WHERE lower(file_name) LIKE '%.zip';
DELETE FROM external_plugin_links WHERE plugin_name LIKE '%.zip';
UPDATE external_plugin_updates SET status = 'cancelled' WHERE status IN ('queued', 'waiting') AND EXISTS (SELECT 1 FROM jsonb_array_elements(items) i WHERE lower(i->>'file') LIKE '%.zip');
DELETE FROM external_server_plugins WHERE kind = 'datapack';
ALTER TABLE external_server_plugins DROP COLUMN kind;
