/**
 * What the malware checks found among a Minecraft server's files, other than its plugins and datapacks. For Arcten's own
 * servers, whose `bindingId` is the server's id, and those at a hosting provider. The worker does the checks (see
 * apps/worker/src/server-files.ts).
 */
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { ApiError, ErrorBody, notFound, requireAuth } from "../http.js";
import { checkFilesSoon } from "../plugin-scan.js";
import { Id } from "../schemas.js";
import { auditServer, serverAccess } from "../server-access.js";

const BindingParams = z.object({ orgId: Id, bindingId: Id });

const FileCheckOut = z.object({
  /** When the last full check ended, or null when there hasn't been one. */
  checkedAt: z.string().nullable(),
  /** A check is waiting or under way. */
  checking: z.boolean(),
  /** False when the server has more folders than Arcten looks in, or some couldn't be read. */
  complete: z.boolean(),
  error: z.string().nullable(),
  /** Files looked through, and those that weren't because they are too big or couldn't be read. */
  filesChecked: z.number(),
  filesSkipped: z.number(),
  /** Files with signs of malware, known malware first. */
  found: z.array(z.object({
    path: z.string(), size: z.number().nullable(),
    /** "malware": a known kind. "suspicious": it does things malware does. */
    result: z.enum(["malware", "suspicious"]),
    signs: z.array(z.string()),
    /** Someone looked into this exact file and marked it as safe. */
    trusted: z.boolean(),
  })),
});

interface Binding { id: string; organization_id: string; connection_id: string | null }

export const serverFileRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql } = app.deps;

  async function findBinding(orgId: string, bindingId: string): Promise<Binding> {
    const [b] = await sql<Binding[]>`SELECT id, organization_id, connection_id FROM external_server_bindings WHERE id = ${bindingId} AND organization_id = ${orgId}`;
    if (!b) throw notFound("Server");
    return b;
  }

  async function state(b: Binding): Promise<z.infer<typeof FileCheckOut>> {
    const [[check], [count], found] = await Promise.all([
      sql<{ checked_at: Date | null; checking: boolean; complete: boolean; error: string | null }[]>`
        SELECT checked_at, (check_after <= now() OR (started_at IS NOT NULL AND error IS NULL)) AS checking, complete, error FROM external_server_file_checks WHERE binding_id = ${b.id}`,
      sql<{ checked: number; skipped: number }[]>`
        SELECT count(*) FILTER (WHERE scan_result IS NOT NULL)::int AS checked, count(*) FILTER (WHERE scan_result IS NULL)::int AS skipped FROM external_server_files WHERE binding_id = ${b.id}`,
      sql<{ path: string; file_size: string | null; scan_result: "malware" | "suspicious"; scan_signs: string[]; trusted: boolean }[]>`
        SELECT path, file_size, scan_result, scan_signs, EXISTS (SELECT 1 FROM trusted_plugin_files t WHERE t.organization_id = ${b.organization_id} AND t.sha512 = f.sha512) AS trusted
        FROM external_server_files f WHERE binding_id = ${b.id} AND scan_result IN ('malware', 'suspicious')
          -- A datapack is shown with the plugins.
          AND NOT EXISTS (SELECT 1 FROM external_server_plugins p WHERE p.binding_id = f.binding_id AND p.kind = 'datapack' AND p.sha512 = f.sha512 AND right(f.path, length(p.file_name) + 11) = '/datapacks/' || p.file_name)
        ORDER BY scan_result = 'malware' DESC, path LIMIT 200`,
    ]);
    return {
      checkedAt: check?.checked_at?.toISOString() ?? null, checking: !check || check.checking, complete: check?.complete ?? true, error: check?.error ?? null,
      filesChecked: count!.checked, filesSkipped: count!.skipped,
      found: found.map((f) => ({ path: f.path, size: f.file_size === null ? null : Number(f.file_size), result: f.scan_result, signs: f.scan_signs, trusted: f.trusted })),
    };
  }

  app.get("/organizations/:orgId/providers/servers/:bindingId/file-check", {
    schema: {
      tags: ["Hosting Providers"], summary: "What the malware checks found among a server's files: mods, libraries, zips, scripts and programs. Plugins and datapacks are listed with the server's plugins.",
      params: BindingParams, response: { 200: FileCheckOut, 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req) => {
    const access = await serverAccess(sql, requireAuth(req), req.params.orgId);
    const b = await findBinding(req.params.orgId, req.params.bindingId);
    await access.require(b, "view");
    return state(b);
  });

  app.post("/organizations/:orgId/providers/servers/:bindingId/file-check", {
    schema: {
      tags: ["Hosting Providers"], summary: "Look through a server's files for malware now. This runs in the background and can take some minutes.",
      params: BindingParams, response: { 200: FileCheckOut, 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req) => {
    const access = await serverAccess(sql, requireAuth(req), req.params.orgId);
    const b = await findBinding(req.params.orgId, req.params.bindingId);
    await access.require(b, "plugins");
    await checkFilesSoon(sql, b.id);
    return state(b);
  });

  app.put("/organizations/:orgId/providers/servers/:bindingId/file-check/trust", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Mark a file that has signs of malware as safe, or take that back. Counts for this exact file on every server of the organisation, not for other versions of it. Audited.",
      params: BindingParams, body: z.object({ path: z.string().min(2).max(4096), trusted: z.boolean() }),
      response: { 200: FileCheckOut, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const access = await serverAccess(sql, auth, req.params.orgId);
    const b = await findBinding(req.params.orgId, req.params.bindingId);
    await access.requirePluginLinks(b);
    const { path, trusted } = req.body;
    const [f] = await sql<{ sha512: string | null; scan_result: string | null; scan_signs: string[] }[]>`SELECT sha512, scan_result, scan_signs FROM external_server_files WHERE binding_id = ${b.id} AND path = ${path}`;
    if (!f) throw notFound("File");
    if (!f.sha512 || (trusted && f.scan_result !== "malware" && f.scan_result !== "suspicious")) throw new ApiError(409, "nothing_to_trust", "Arcten found no signs of malware in this file.");
    if (trusted) await sql`INSERT INTO trusted_plugin_files (organization_id, sha512, file_name, created_by) VALUES (${b.organization_id}, ${f.sha512}, ${path}, ${auth.userId}) ON CONFLICT DO NOTHING`;
    else await sql`DELETE FROM trusted_plugin_files WHERE organization_id = ${b.organization_id} AND sha512 = ${f.sha512}`;
    await auditServer(sql, req, b.organization_id, b, trusted ? "provider.server.file.trust" : "provider.server.file.untrust", { path, sha512: f.sha512, found: f.scan_signs });
    return state(b);
  });
};
