DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM minecraft_servers WHERE software IN ('forge', 'neoforge')) THEN
        RAISE EXCEPTION 'Cannot remove Forge/NeoForge support while Forge or NeoForge servers exist';
    END IF;
END $$;

ALTER TABLE minecraft_servers DROP CONSTRAINT IF EXISTS minecraft_servers_software_check;
ALTER TABLE minecraft_servers ADD CONSTRAINT minecraft_servers_software_check
    CHECK (software IN ('paper', 'purpur', 'vanilla', 'velocity', 'fabric', 'custom', 'bedrock'));
