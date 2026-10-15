DELETE FROM minecraft_servers WHERE edition = 'bedrock';
ALTER TABLE minecraft_servers DROP CONSTRAINT IF EXISTS minecraft_servers_software_check;
ALTER TABLE minecraft_servers ADD CONSTRAINT minecraft_servers_software_check
    CHECK (software IN ('paper', 'purpur', 'vanilla', 'velocity', 'custom'));
ALTER TABLE minecraft_servers DROP CONSTRAINT IF EXISTS minecraft_servers_java_version_check;
ALTER TABLE minecraft_servers ADD CONSTRAINT minecraft_servers_java_version_check
    CHECK (java_version IN (8, 11, 17, 21, 25));
ALTER TABLE minecraft_servers ALTER COLUMN java_version SET NOT NULL;
ALTER TABLE minecraft_servers DROP COLUMN IF EXISTS edition;
