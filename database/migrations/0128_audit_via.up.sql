-- What a person's action came through when they weren't signed in to the panel themselves: an app they
-- connected, such as Claude, or an API token. The name is kept as it was then, so the log still says it
-- after the app is disconnected or the token is deleted.
ALTER TABLE audit_events
    ADD COLUMN via_kind text CHECK (via_kind IN ('app', 'token')),
    ADD COLUMN via_name text,
    ADD CONSTRAINT audit_events_via_complete CHECK ((via_kind IS NULL) = (via_name IS NULL));
