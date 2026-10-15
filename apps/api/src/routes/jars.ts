import { createHash } from "node:crypto";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { audit } from "../audit.js";
import { ApiError, demand, ErrorBody, noContent, notFound, orgSubject, requireAuth } from "../http.js";
import { verifyJarLink } from "../jars.js";
import { Id, isoReq } from "../schemas.js";
import { newId } from "../security.js";

const MAX_JAR = 200 * 1024 * 1024;

const JarOut = z.object({
  id: Id, name: z.string(), kind: z.enum(["server", "proxy"]), mcVersion: z.string(), filename: z.string(),
  sha256: z.string(), sizeBytes: z.number(), uploadedBy: z.string().nullable(), createdAt: z.string(),
  usedBy: z.array(z.object({ id: Id, name: z.string() })),
});
type JarRow = { id: string; name: string; kind: "server" | "proxy"; mc_version: string; filename: string; sha256: string; size_bytes: string; uploader: string | null; created_at: Date; used_by: { id: string; name: string }[] | null };
const toJar = (r: JarRow) => ({ id: r.id, name: r.name, kind: r.kind, mcVersion: r.mc_version, filename: r.filename, sha256: r.sha256, sizeBytes: Number(r.size_bytes), uploadedBy: r.uploader, createdAt: isoReq(r.created_at), usedBy: r.used_by ?? [] });

export const jarRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql, mk } = app.deps;
  // Jar uploads are sent as raw bytes (no base64 inflation), scoped to this plugin.
  app.addContentTypeParser(["application/octet-stream", "application/java-archive"], { parseAs: "buffer", bodyLimit: MAX_JAR }, (_req, body, done) => done(null, body));

  const select = (where: ReturnType<typeof sql>) => sql<JarRow[]>`
    SELECT j.id, j.name, j.kind, j.mc_version, j.filename, j.sha256, j.size_bytes, j.created_at, u.display_name AS uploader,
      (SELECT json_agg(json_build_object('id', m.id, 'name', m.name) ORDER BY m.name) FROM minecraft_servers m WHERE m.jar_id = j.id AND m.deleted_at IS NULL) AS used_by
    FROM minecraft_jars j LEFT JOIN users u ON u.id = j.uploaded_by WHERE j.deleted_at IS NULL AND ${where} ORDER BY j.created_at DESC`;

  app.get("/organizations/:orgId/minecraft/jars", {
    schema: { tags: ["Minecraft jars"], summary: "Uploaded jars in this organisation", params: z.object({ orgId: Id }), querystring: z.object({ kind: z.enum(["server", "proxy"]).optional() }), response: { 200: z.object({ items: z.array(JarOut) }) } },
  }, async (req) => {
    demand(await orgSubject(sql, requireAuth(req), req.params.orgId), "project.read");
    return { items: (await select(req.query.kind ? sql`j.organization_id = ${req.params.orgId} AND j.kind = ${req.query.kind}` : sql`j.organization_id = ${req.params.orgId}`)).map(toJar) };
  });

  app.post("/organizations/:orgId/minecraft/jars", {
    bodyLimit: MAX_JAR,
    schema: {
      tags: ["Minecraft jars"], summary: "Upload a jar (raw bytes, Content-Type: application/octet-stream). Uploading the same file twice returns the existing entry.",
      params: z.object({ orgId: Id }),
      querystring: z.object({
        name: z.string().trim().min(1).max(80),
        kind: z.enum(["server", "proxy"]),
        mcVersion: z.string().trim().regex(/^[0-9][0-9A-Za-z.\-_]{0,30}$/, "A version such as 1.21.4 or 3.4.0"),
        filename: z.string().trim().max(200).default("server.jar"),
      }),
      response: { 201: JarOut.extend({ existing: z.boolean() }), 400: ErrorBody, 413: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    demand(await orgSubject(sql, auth, req.params.orgId), "service.deploy");
    const body = req.body as unknown;
    if (!Buffer.isBuffer(body) || body.length === 0) throw new ApiError(400, "empty_upload", "Send the jar's bytes with Content-Type: application/octet-stream.");
    // Jars are zip files: check the local-file-header magic so a stray HTML page or text file is caught early.
    if (body.length < 4 || body.readUInt32LE(0) !== 0x04034b50) throw new ApiError(400, "not_a_jar", "That file isn't a .jar (zip) file.");
    const sha256 = createHash("sha256").update(body).digest("hex");
    const [dup] = await select(sql`j.organization_id = ${req.params.orgId} AND j.sha256 = ${sha256}`);
    if (dup) return reply.code(201).send({ ...toJar(dup), existing: true });
    const id = newId();
    const q = req.query;
    const filename = q.filename.replace(/[^\w.\-+ ]/g, "_");
    await sql`INSERT INTO minecraft_jars (id, organization_id, name, kind, mc_version, filename, sha256, size_bytes, content, uploaded_by)
              VALUES (${id}, ${req.params.orgId}, ${q.name}, ${q.kind}, ${q.mcVersion}, ${filename}, ${sha256}, ${body.length}, ${body}, ${auth.userId})`;
    await audit(sql, req, { organizationId: req.params.orgId, action: "minecraft.jar.upload", targetType: "minecraft_jar", targetId: id, outcome: "success", metadata: { name: q.name, kind: q.kind, version: q.mcVersion, sha256, sizeBytes: body.length } });
    const [row] = await select(sql`j.id = ${id}`);
    return reply.code(201).send({ ...toJar(row!), existing: false });
  });

  app.delete("/organizations/:orgId/minecraft/jars/:jarId", {
    schema: { tags: ["Minecraft jars"], summary: "Delete an uploaded jar (refused while servers use it)", params: z.object({ orgId: Id, jarId: Id }), response: { 204: z.null(), 404: ErrorBody, 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    demand(await orgSubject(sql, auth, req.params.orgId), "service.deploy");
    const [j] = await select(sql`j.id = ${req.params.jarId} AND j.organization_id = ${req.params.orgId}`);
    if (!j) throw notFound("Jar");
    if (j.used_by?.length) throw new ApiError(409, "jar_in_use", `Still used by ${j.used_by.map((u) => u.name).join(", ")}. Switch them to another jar first.`);
    // Free the storage now; keep the row so history and audit references stay readable.
    await sql`UPDATE minecraft_jars SET deleted_at = now(), content = ''::bytea WHERE id = ${j.id}`;
    await audit(sql, req, { organizationId: req.params.orgId, action: "minecraft.jar.delete", targetType: "minecraft_jar", targetId: j.id, outcome: "success", metadata: { name: j.name, sha256: j.sha256 } });
    return noContent(reply);
  });

  // Node download: no session; authorised by a signed, expiring link for one node and one jar.
  app.get("/agent/jars/:jarId", {
    schema: { tags: ["Agent"], summary: "Download an uploaded jar (signed link, issued to one node)", security: [], params: z.object({ jarId: Id }),
      querystring: z.object({ node: Id, exp: z.coerce.number().int(), sig: z.string().max(100) }) },
  }, async (req, reply) => {
    const v = verifyJarLink(mk, req.params.jarId, req.query.node, req.query.exp, req.query.sig);
    if (v !== "ok") throw new ApiError(403, "link_" + v, v === "expired" ? "This download link has expired. Start the server again to get a new one." : "Invalid download link.");
    const [ok] = await sql`SELECT 1 FROM nodes WHERE id = ${req.query.node} AND removed_at IS NULL`;
    if (!ok) throw new ApiError(403, "node_removed", "That node is no longer part of this platform.");
    const [j] = await sql<{ content: Buffer; sha256: string; filename: string }[]>`SELECT content, sha256, filename FROM minecraft_jars WHERE id = ${req.params.jarId} AND deleted_at IS NULL`;
    if (!j) throw notFound("Jar");
    return reply.header("content-type", "application/java-archive").header("x-lodestar-sha256", j.sha256)
      .header("content-disposition", `attachment; filename="${j.filename}"`).send(j.content);
  });
};
