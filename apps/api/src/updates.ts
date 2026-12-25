/**
 * Agent release publishing and rollout creation. The worker (apps/worker/src/rollouts.ts) advances rollouts.
 */
import type { TransactionSql } from "postgres";
import type { Sql } from "./db.js";
import { ApiError } from "./http.js";
import { compareVersions, isVersion, keyIdOf, verifyPackage, type ReleasePackage } from "./release-format.js";
import { newId } from "./security.js";

export interface UpdateSettings {
  trustedKeys: { keyId: string; publicKeyPem: string; label: string; addedAt: string }[];
  autoRollout: boolean;
  batchPercent: number;
  verifyTimeoutSeconds: number;
}

const DEFAULTS: UpdateSettings = { trustedKeys: [], autoRollout: true, batchPercent: 25, verifyTimeoutSeconds: 180 };

export async function updateSettings(sql: Sql | TransactionSql): Promise<UpdateSettings> {
  const [row] = await sql<{ value: Partial<UpdateSettings> }[]>`SELECT value FROM platform_settings WHERE key = 'updates'`;
  return { ...DEFAULTS, ...(row?.value ?? {}) };
}

export async function saveUpdateSettings(sql: Sql | TransactionSql, s: UpdateSettings) {
  await sql`INSERT INTO platform_settings (key, value) VALUES ('updates', ${sql.json(s as never)})
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
}

export async function trustedReleaseKeys(sql: Sql | TransactionSql): Promise<string[]> {
  return (await updateSettings(sql)).trustedKeys.map((k) => k.publicKeyPem);
}

export function normaliseKey(pem: string): { pem: string; keyId: string } {
  try {
    const keyId = keyIdOf(pem);
    return { pem: pem.trim() + "\n", keyId };
  } catch {
    throw new ApiError(400, "invalid_key", "That isn't an Ed25519 public key in PEM format (-----BEGIN PUBLIC KEY-----).");
  }
}

/** Verifies and stores a release package. Returns the new release's ID. */
export async function publishRelease(sql: Sql, pkg: ReleasePackage, userId: string | null, notes?: string) {
  const keys = await trustedReleaseKeys(sql);
  let verified;
  try {
    verified = verifyPackage(pkg, keys);
  } catch (e) {
    throw new ApiError(400, "release_rejected", `Release rejected: ${(e as Error).message}`);
  }
  const { manifest, files, keyId } = verified;
  const id = newId();
  try {
    await sql.begin(async (tx) => {
      await tx`INSERT INTO agent_releases (id, version, channel, manifest_raw, signature, key_id, notes, published_by)
               VALUES (${id}, ${manifest.version}, ${manifest.channel}, ${pkg.manifest}, ${pkg.signature}, ${keyId}, ${notes ?? manifest.notes ?? null}, ${userId})`;
      for (const f of manifest.files) {
        await tx`INSERT INTO agent_release_files (release_id, name, sha256, size_bytes, content) VALUES (${id}, ${f.name}, ${f.sha256}, ${f.size}, ${files[f.name]!})`;
      }
    });
  } catch (e) {
    if ((e as { code?: string }).code === "23505") throw new ApiError(409, "version_exists", `Version ${manifest.version} has already been published.`);
    throw e;
  }
  return { id, version: manifest.version, channel: manifest.channel, keyId };
}

/** Rebuilds the exact package for a release (sent to nodes at dispatch time). */
export async function loadPackage(sql: Sql, releaseId: string): Promise<ReleasePackage | null> {
  const [r] = await sql<{ manifest_raw: string; signature: string; key_id: string }[]>`SELECT manifest_raw, signature, key_id FROM agent_releases WHERE id = ${releaseId}`;
  if (!r) return null;
  const files = await sql<{ name: string; content: Buffer }[]>`SELECT name, content FROM agent_release_files WHERE release_id = ${releaseId}`;
  return { format: "arcten-release/1", manifest: r.manifest_raw, signature: r.signature, keyId: r.key_id, files: Object.fromEntries(files.map((f) => [f.name, f.content.toString("base64")])) };
}

/**
 * Creates a rollout for a release: every eligible node (not held, on a matching channel, older agent),
 * online then least-loaded first, so the canary is a reachable node with the least to lose. Supersedes
 * older active rollouts.
 */
export async function startRollout(sql: Sql, releaseId: string, userId: string | null, opts: { nodeIds?: string[]; batchPercent?: number } = {}) {
  const [rel] = await sql<{ version: string; channel: string; withdrawn_at: Date | null }[]>`SELECT version, channel, withdrawn_at FROM agent_releases WHERE id = ${releaseId}`;
  if (!rel) throw new ApiError(404, "not_found", "Release not found");
  if (rel.withdrawn_at) throw new ApiError(409, "withdrawn", "This release was withdrawn.");
  const s = await updateSettings(sql);
  const nodes = await sql<{ id: string; name: string; agent_version: string | null; update_channel: string; update_hold: boolean; load: number }[]>`
    SELECT n.id, n.name, n.agent_version, n.update_channel, n.update_hold,
      coalesce(jsonb_array_length(n.observed_containers), 0) AS load
    FROM nodes n WHERE n.removed_at IS NULL AND n.connection_state <> 'never_connected'
      ${opts.nodeIds ? sql`AND n.id = ANY(${opts.nodeIds}::uuid[])` : sql``}
    ORDER BY (n.connection_state = 'connected') DESC, load, n.name`;
  const eligible = nodes.filter((n) =>
    (opts.nodeIds || !n.update_hold) &&
    (rel.channel === "stable" || n.update_channel === "beta") &&
    (!n.agent_version || !isVersion(n.agent_version) || compareVersions(rel.version, n.agent_version) > 0));
  if (!eligible.length) throw new ApiError(409, "nothing_to_update", opts.nodeIds ? "That node already runs this version or newer." : "Every node already runs this version or newer (or is held).");
  const id = newId();
  await sql.begin(async (tx) => {
    // Lock out concurrent rollout creation, then supersede older active rollouts for overlapping nodes.
    await tx`SELECT pg_advisory_xact_lock(hashtext('arcten-agent-rollouts'))`;
    if (!opts.nodeIds) {
      await tx`UPDATE agent_rollouts SET status = 'superseded', finished_at = now(), updated_at = now(),
                 paused_reason = ${`Superseded by ${rel.version}`}
               WHERE status IN ('running', 'paused')`;
    } else {
      const [busy] = await tx`SELECT 1 FROM agent_rollout_nodes rn JOIN agent_rollouts r ON r.id = rn.rollout_id
                              WHERE r.status = 'running' AND rn.node_id = ANY(${opts.nodeIds}::uuid[]) AND rn.state IN ('updating', 'verifying')`;
      if (busy) throw new ApiError(409, "update_in_progress", "That node is being updated right now.");
    }
    await tx`INSERT INTO agent_rollouts (id, release_id, batch_percent, created_by) VALUES (${id}, ${releaseId}, ${opts.batchPercent ?? s.batchPercent}, ${userId})`;
    let pos = 0;
    for (const n of eligible) {
      await tx`INSERT INTO agent_rollout_nodes (rollout_id, node_id, position, from_version) VALUES (${id}, ${n.id}, ${pos++}, ${n.agent_version})`;
    }
  });
  return { id, nodes: eligible.length };
}
