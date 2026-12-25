CREATE TABLE IF NOT EXISTS provider_oauth_states (
  id            TEXT PRIMARY KEY,
  connection_id UUID NOT NULL REFERENCES hosting_provider_connections(id) ON DELETE CASCADE,
  organization_id UUID NOT NULL,
  code_verifier TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_provider_oauth_states_created ON provider_oauth_states (created_at);
