DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM minecraft_servers WHERE software = 'fabric') THEN
        RAISE EXCEPTION 'Cannot remove Fabric support while Fabric servers exist; migrate or remove those servers first.';
    END IF;
END $$;

ALTER TABLE minecraft_servers DROP CONSTRAINT IF EXISTS minecraft_servers_software_check;
ALTER TABLE minecraft_servers ADD CONSTRAINT minecraft_servers_software_check
    CHECK (software IN ('paper', 'purpur', 'vanilla', 'velocity', 'custom', 'bedrock'));
