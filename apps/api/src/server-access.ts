/**
 * Who may do what with a Minecraft server, for the features that work on Arcten's own servers and on
 * those at a hosting provider alike (restarts, updates, the Arcten plugin, lag reports).
 *
 * A server at a provider goes by the organisation's "providers" permissions. One of Arcten's own goes by
 * the access a person has to that server. A server without a connection is one of Arcten's own.
 */
import type { FastifyRequest } from "fastify";
import { serverAudit } from "@arcten/core/server-control";
import { hasAccess } from "./access.js";
import { audit } from "./audit.js";
import type { Sql } from "./db.js";
import { forbidden, orgSubject, type AuthContext } from "./http.js";
import { can, type Permission } from "./rbac.js";

export interface SharedServer { id: string; connection_id: string | null }

/** What each kind of action needs. */
const NEEDS = {
  view: { provider: "providers.view", own: "service.view" },
  restart: { provider: "providers.operate", own: "service.restart" },
  schedule: { provider: "providers.operate", own: "service.settings.edit" },
  /** Moving the server to another build. */
  software: { provider: "providers.operate", own: "service.deploy" },
  plugins: { provider: "providers.operate", own: "mc.plugins.manage" },
  /** Console commands, now or on a schedule. */
  console: { provider: "providers.operate", own: "service.console" },
  /** Kicking players and making them operators. */
  players: { provider: "providers.operate", own: "mc.players.manage" },
  /** Bans and the allowlist. */
  allowlist: { provider: "providers.operate", own: "mc.allowlist.manage" },
  /** Taking the Arcten plugin off. */
  removePlugins: { provider: "providers.manage", own: "mc.plugins.manage" },
} as const satisfies Record<string, { provider: Permission; own: string }>;
export type ServerNeed = keyof typeof NEEDS;

/** One person's access to an organisation's servers. Answers 404 when they aren't in the organisation. */
export async function serverAccess(sql: Sql, auth: AuthContext, orgId: string) {
  const subject = await orgSubject(sql, auth, orgId);
  const admin = subject.platformRole !== "none" || subject.orgRole === "org_admin";
  const tokenAllows = (permission: string) => !subject.tokenScopes?.length || subject.tokenScopes.includes(permission);
  const onTarget = async (type: "minecraft_server" | "organization", id: string, permission: string) =>
    (admin && tokenAllows(permission))
    || hasAccess(sql, { userId: auth.userId, platformRole: auth.platformRole, tokenScopes: auth.tokenScopes, tokenOrganizationId: auth.tokenOrganizationId, orgId, target: { type, id }, permission });

  const allows = async (server: SharedServer, need: ServerNeed) =>
    server.connection_id ? can(subject, NEEDS[need].provider) : onTarget("minecraft_server", server.id, NEEDS[need].own);
  return {
    async require(server: SharedServer, need: ServerNeed) {
      if (!(await allows(server, need))) throw forbidden(server.connection_id ? NEEDS[need].provider : NEEDS[need].own);
    },
    allows,
    /** For work on several servers, each of which is checked by itself: refuse it outright when this person may do it on none of them. */
    async requireAny(ids: string[], need: ServerNeed) {
      const found = await sql<SharedServer[]>`SELECT id, connection_id FROM external_server_bindings WHERE organization_id = ${orgId} AND id = ANY(${ids})`;
      const allowed = await Promise.all(found.map((s) => allows(s, need)));
      if (!allowed.some(Boolean) && !can(subject, NEEDS[need].provider)) throw forbidden(found.some((s) => !s.connection_id) ? NEEDS[need].own : NEEDS[need].provider);
    },
    /** The servers this person may see. */
    async visible<T extends SharedServer>(servers: readonly T[]): Promise<T[]> {
      const seen = await Promise.all(servers.map((s) => allows(s, "view")));
      return servers.filter((_, i) => seen[i]);
    },
    /** Linking a plugin to its page counts on every server, so access to one server isn't enough. */
    async requirePluginLinks(server: SharedServer) {
      if (can(subject, "providers.manage") || (!server.connection_id && await onTarget("organization", orgId, "mc.plugins.manage"))) return;
      throw forbidden(server.connection_id ? "providers.manage" : "mc.plugins.manage for the whole organisation");
    },
  };
}

/** Record something done to a server, among the other events of its kind. `action` is what it is called for a provider's server. */
export function auditServer(sql: Sql, req: FastifyRequest, orgId: string, server: SharedServer, action: string, metadata: Record<string, unknown>) {
  return audit(sql, req, { organizationId: orgId, ...serverAudit(server.connection_id, action), targetId: server.id, outcome: "success", metadata });
}
