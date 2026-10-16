ALTER TABLE minecraft_servers DROP CONSTRAINT IF EXISTS minecraft_servers_software_check;
ALTER TABLE minecraft_servers ADD CONSTRAINT minecraft_servers_software_check
    CHECK (software IN ('paper', 'purpur', 'vanilla', 'velocity', 'fabric', 'forge', 'neoforge', 'custom', 'bedrock'));
