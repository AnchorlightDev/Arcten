-- Connections for all organisations can't be kept: the apps have to be connected again.
-- Their access tokens go with them (ON DELETE CASCADE).
DELETE FROM oauth_authorization_codes WHERE organization_id IS NULL;
DELETE FROM oauth_grants WHERE organization_id IS NULL;
ALTER TABLE oauth_authorization_codes ALTER COLUMN organization_id SET NOT NULL;
ALTER TABLE oauth_grants ALTER COLUMN organization_id SET NOT NULL;
