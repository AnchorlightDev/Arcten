-- Lodestar migration 0008: granular access control.
--
-- Layered on top of the coarse organisation roles from 0001 (which stay the
-- baseline for org-wide checks). This adds, within an organisation:
--   * custom roles (a named bundle of granular permissions),
--   * permission groups (reusable sets of users),
--   * role grants that bind a subject (a user OR a group) to a role (a built-in
--     key OR a custom role) at a resource scope (organisation, project, service,
--     Minecraft server or Minecraft network).
--
-- Built-in roles and the permission catalogue live in code (apps/api/src/access.ts);
-- only custom roles are stored here. Effective permissions are computed per
-- request against current rows, so revoking a grant or group membership takes
-- effect immediately.

CREATE TABLE custom_roles (
    id               uuid PRIMARY KEY,
    organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    -- Stable key referenced by grants; unique within the organisation.
    key              text NOT NULL CHECK (key ~ '^[a-z0-9]([a-z0-9_-]{0,46}[a-z0-9])?$'),
    name             text NOT NULL,
    description      text NOT NULL DEFAULT '',
    permissions      text[] NOT NULL DEFAULT '{}',
    resource_version bigint NOT NULL DEFAULT 1,
    created_by       uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now(),
    UNIQUE (organization_id, key)
);

CREATE TABLE permission_groups (
    id               uuid PRIMARY KEY,
    organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    name             text NOT NULL,
    description      text NOT NULL DEFAULT '',
    created_by       uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now(),
    UNIQUE (organization_id, name)
);

CREATE TABLE permission_group_members (
    group_id   uuid NOT NULL REFERENCES permission_groups(id) ON DELETE CASCADE,
    user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (group_id, user_id)
);
CREATE INDEX permission_group_members_user ON permission_group_members(user_id);

CREATE TABLE role_grants (
    id               uuid PRIMARY KEY,
    organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    -- Subject: exactly one of user_id / group_id.
    user_id          uuid REFERENCES users(id) ON DELETE CASCADE,
    group_id         uuid REFERENCES permission_groups(id) ON DELETE CASCADE,
    -- Role: exactly one of role_key (built-in) / custom_role_id.
    role_key         text,
    custom_role_id   uuid REFERENCES custom_roles(id) ON DELETE CASCADE,
    scope_type       text NOT NULL CHECK (scope_type IN
                        ('organization', 'project', 'service', 'minecraft_server', 'minecraft_network')),
    scope_id         uuid NOT NULL,
    -- For network-scoped grants: whether they flow to the network's member servers.
    inherit          boolean NOT NULL DEFAULT true,
    created_by       uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at       timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT role_grants_one_subject CHECK ((user_id IS NOT NULL) <> (group_id IS NOT NULL)),
    CONSTRAINT role_grants_one_role    CHECK ((role_key IS NOT NULL) <> (custom_role_id IS NOT NULL))
);
CREATE INDEX role_grants_user  ON role_grants(user_id)  WHERE user_id  IS NOT NULL;
CREATE INDEX role_grants_group ON role_grants(group_id) WHERE group_id IS NOT NULL;
CREATE INDEX role_grants_scope ON role_grants(scope_type, scope_id);

-- No duplicate grant of the same role to the same subject at the same scope.
CREATE UNIQUE INDEX role_grants_unique ON role_grants (
    organization_id, scope_type, scope_id,
    coalesce(user_id, group_id),
    coalesce(role_key, custom_role_id::text)
);
