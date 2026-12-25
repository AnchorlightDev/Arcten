CREATE TABLE database_imports (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  database_id   uuid NOT NULL REFERENCES managed_databases(id),
  operation_id  uuid REFERENCES operations(id),
  engine        text NOT NULL,
  source_host   text NOT NULL,
  source_password_cipher      bytea NOT NULL,
  source_password_key_version integer NOT NULL DEFAULT 1,
  requested_by  uuid REFERENCES users(id),
  status        text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'succeeded', 'failed')),
  error         text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz
);

CREATE INDEX idx_database_imports_database_id ON database_imports(database_id);
