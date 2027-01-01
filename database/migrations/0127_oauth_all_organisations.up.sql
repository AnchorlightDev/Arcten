-- A connected app can be for one organisation or for all of them. Without an organisation it reaches
-- every organisation the person is a member of at the time of each call, including ones joined later.
ALTER TABLE oauth_grants ALTER COLUMN organization_id DROP NOT NULL;
ALTER TABLE oauth_authorization_codes ALTER COLUMN organization_id DROP NOT NULL;
