-- Lodestar migration 0012: native Bedrock servers (spec §12).
--
-- Bedrock is a first-class edition alongside Java, sharing the minecraft_servers
-- table (and its lifecycle, console, files, backups and ports). Bedrock runs
-- Mojang's native Bedrock Dedicated Server over UDP and has no Java runtime, so
-- java_version becomes optional and `software` gains a 'bedrock' value.

ALTER TABLE minecraft_servers
    ADD COLUMN edition text NOT NULL DEFAULT 'java' CHECK (edition IN ('java', 'bedrock'));

ALTER TABLE minecraft_servers DROP CONSTRAINT IF EXISTS minecraft_servers_software_check;
ALTER TABLE minecraft_servers ADD CONSTRAINT minecraft_servers_software_check
    CHECK (software IN ('paper', 'purpur', 'vanilla', 'velocity', 'custom', 'bedrock'));

ALTER TABLE minecraft_servers ALTER COLUMN java_version DROP NOT NULL;
ALTER TABLE minecraft_servers DROP CONSTRAINT IF EXISTS minecraft_servers_java_version_check;
ALTER TABLE minecraft_servers ADD CONSTRAINT minecraft_servers_java_version_check
    CHECK (java_version IS NULL OR java_version IN (8, 11, 17, 21, 25));
