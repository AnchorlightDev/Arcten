-- One GitHub App installation (a GitHub account) can serve several Arcten organisations.
-- github_installations.organization_id stays as the organisation that first connected it.
CREATE TABLE github_installation_orgs (
    installation_id  bigint NOT NULL REFERENCES github_installations(id) ON DELETE CASCADE,
    organization_id  uuid   NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    linked_by        uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at       timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (installation_id, organization_id)
);
CREATE INDEX github_installation_orgs_org ON github_installation_orgs(organization_id);
INSERT INTO github_installation_orgs (installation_id, organization_id)
SELECT id, organization_id FROM github_installations WHERE organization_id IS NOT NULL
ON CONFLICT DO NOTHING;
