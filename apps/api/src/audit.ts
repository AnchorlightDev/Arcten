import type { FastifyRequest } from "fastify";
import type { TransactionSql } from "postgres";
import type { Sql } from "./db.js";
import { newId } from "./security.js";

export interface AuditInput {
  organizationId?: string | null;
  action: string;
  targetType: string;
  targetId?: string | null;
  outcome: "success" | "failure" | "denied";
  metadata?: Record<string, unknown>;
  actorLabel?: string;
}

/** Keys that must never be written to the audit log. */
const SECRET_KEYS = /pass(word)?|secret|token|key|credential/i;

function redact(meta: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) out[k] = SECRET_KEYS.test(k) ? "[redacted]" : v;
  return out;
}

export async function audit(sql: Sql | TransactionSql, req: FastifyRequest, e: AuditInput): Promise<void> {
  await sql`
    INSERT INTO audit_events (id, organization_id, actor_user_id, actor_label, action, target_type,
      target_id, outcome, ip_address, correlation_id, metadata, via_kind, via_name)
    VALUES (${newId()}, ${e.organizationId ?? null}, ${req.auth?.userId ?? null},
      ${e.actorLabel ?? req.auth?.email ?? "anonymous"}, ${e.action}, ${e.targetType},
      ${e.targetId ?? null}, ${e.outcome}, ${req.ip || null}, ${String(req.id)},
      ${sql.json(redact(e.metadata ?? {}) as never)}, ${req.auth?.via?.kind ?? null}, ${req.auth?.via?.name ?? null})`;
}
