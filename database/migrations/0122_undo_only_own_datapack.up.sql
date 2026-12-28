-- An updated datapack keeps its file name, so the name doesn't tell whether someone has put another file there
-- since. The checksum of the file the update installed does. NULL for plugins, whose name changes with the version.
ALTER TABLE external_plugin_previous ADD COLUMN sha512 text;
