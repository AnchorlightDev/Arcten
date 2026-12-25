-- latest_build is now the newest build a server's provider offers, which is what an update installs.
-- project_build is the newest one the project itself has released. Providers can be some days behind.
ALTER TABLE external_server_software ADD COLUMN project_build integer;
-- What is stored came from the project alone, so every server is checked again.
UPDATE external_server_software SET check_after = now();
