import type { TransactionSql } from "postgres";
import { ApiError } from "./http.js";

export interface MovingService { id: string; name: string; slug: string; github_installation_id: string | number | null }
export interface TransferTarget { organizationId: string; project: { id: string; name: string } }

/**
 * Keeps deployments and database links of these services from changing until the transaction ends.
 * Always services first and in one order, then their links, so two moves can't wait for each other.
 * Links are added while the services stay readable, hence NO KEY UPDATE.
 */
export async function lockMovingServices(tx: TransactionSql, serviceIds: string[]) {
  const ids = [...serviceIds].sort();
  await tx`SELECT id FROM services WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR NO KEY UPDATE`;
  for (const id of ids) await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-service-database-bindings:${id}`}))`;
}

/**
 * Moves one service to another organisation. Lock it with lockMovingServices first. A database that
 * moves in the same transaction must have moved already, so that its link counts as the target's.
 */
export async function moveServiceToOrganization(tx: TransactionSql, s: MovingService, fromOrganizationId: string, target: TransferTarget, userId: string) {
  const [still] = await tx`SELECT 1 FROM services WHERE id = ${s.id} AND organization_id = ${fromOrganizationId} AND deleted_at IS NULL`;
  if (!still) throw new ApiError(409, "service_changed", `${s.name} was moved or deleted a moment ago. Reload and try again.`);
  const [active] = await tx`SELECT 1 FROM deployments WHERE service_id = ${s.id} AND status IN ('queued', 'building', 'deploying') LIMIT 1`;
  if (active) throw new ApiError(409, "deployment_active", `Wait for the running deployment of ${s.name} to finish (or cancel it), then transfer.`);
  // An app can't keep credentials to another organisation's database.
  const crossOrg = await tx<{ env_key: string; name: string }[]>`
    SELECT b.env_key, md.name FROM service_database_bindings b JOIN managed_databases md ON md.id = b.database_id
    WHERE b.service_id = ${s.id} AND b.enabled AND md.organization_id <> ${target.organizationId} ORDER BY b.env_key`;
  if (crossOrg.length) {
    throw new ApiError(409, "database_bindings", `${s.name} uses ${crossOrg.map((b) => `${b.name} (${b.env_key})`).join(", ")}. Transfer the database instead and the services linked to it move too, or unbind it first.`);
  }
  const [clash] = await tx`SELECT 1 FROM services WHERE project_id = ${target.project.id} AND slug = ${s.slug} AND deleted_at IS NULL AND id <> ${s.id}`;
  if (clash) throw new ApiError(409, "slug_taken", `${target.project.name} already has a service called ${s.slug}. Rename one of them first.`);
  await tx`UPDATE services SET organization_id = ${target.organizationId}, project_id = ${target.project.id}, resource_version = resource_version + 1, updated_at = now() WHERE id = ${s.id}`;
  // Keep builds and push deploys working: the target organisation can use the same GitHub account.
  if (s.github_installation_id) await tx`INSERT INTO github_installation_orgs (installation_id, organization_id, linked_by) VALUES (${s.github_installation_id}, ${target.organizationId}, ${userId}) ON CONFLICT DO NOTHING`;
  // Access granted on this service belongs to people in the old organisation.
  const grants = await tx`DELETE FROM role_grants WHERE scope_type = 'service' AND scope_id = ${s.id} RETURNING id`;
  // SFTP logins were issued to members of the old organisation: revoke them.
  const sftp = await tx`UPDATE service_sftp_credentials SET revoked_at = now() WHERE service_id = ${s.id} AND revoked_at IS NULL RETURNING id`;
  await tx`UPDATE service_sftp_credentials SET organization_id = ${target.organizationId} WHERE service_id = ${s.id}`;
  return { removedGrants: grants.length, revokedSftpCredentials: sftp.length };
}
