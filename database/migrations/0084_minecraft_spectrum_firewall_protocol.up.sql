ALTER TABLE minecraft_spectrum_firewalls
  ADD COLUMN protocol text NOT NULL DEFAULT 'tcp' CHECK (protocol IN ('tcp', 'udp'));
