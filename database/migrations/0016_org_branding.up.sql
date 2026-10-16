-- Lodestar migration 0016: per-organisation (workspace) branding.
-- An accent colour and a logo, shown in the panel when the organisation is active.

ALTER TABLE organizations
    ADD COLUMN brand_color text CHECK (brand_color IS NULL OR brand_color ~ '^#[0-9a-fA-F]{6}$'),
    ADD COLUMN logo_url    text;
