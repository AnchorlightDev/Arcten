-- An alert destination can be for one organisation. Without one it gets every alert, those about nodes included.
ALTER TABLE alert_webhooks
    ADD COLUMN organization_id uuid REFERENCES organizations(id) ON DELETE CASCADE,
    -- Set when a destination starts to cover other alerts than before, so that old ones aren't sent all at once.
    ADD COLUMN alerts_from timestamptz;
