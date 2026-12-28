-- A picture for a project. Kept apart from projects so that listing projects never reads the image.
CREATE TABLE project_logos (
    project_id   uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    content_type text NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg', 'image/webp')),
    sha256       text NOT NULL,
    content      bytea NOT NULL,
    updated_at   timestamptz NOT NULL DEFAULT now()
);
