import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { pluginUpdates } from "../src/plugin-updates.js";
import { spigotFilename } from "../src/spiget.js";
import type { Row } from "../src/routes/minecraft-common.js";
import { client, OWNER, setupTestApp } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let serverId: string;
const GiB = 1024 ** 3;
const OLD = "a".repeat(128);
const NEW = "b".repeat(128);

beforeAll(async () => {
  t = await setupTestApp();
  const owner = client(t.app);
  const orgId = (await owner.post("/api/v1/setup", { ...OWNER, bootstrapToken: t.bootstrapToken })).body.organizationId;
  const projectId = (await owner.post(`/api/v1/organizations/${orgId}/projects`, { name: "CfC" })).body.id;
  const ownerId = (await owner.get("/api/v1/auth/me")).body.user.id;
  const nodeId = crypto.randomUUID();
  await t.sql`INSERT INTO nodes (id, name, roles, connection_state, public_ip) VALUES (${nodeId}, 'mc-1', ${["minecraft"]}, 'connected', '203.0.113.9')`;
  serverId = crypto.randomUUID();
  await t.sql`INSERT INTO minecraft_servers
      (id, project_id, organization_id, name, slug, software, mc_version, jar_url, jar_checksum, java_version,
       memory_bytes, cpu_millis, port, eula_accepted_at, eula_accepted_by, node_id, observed_state)
      VALUES (${serverId}, ${projectId}, ${orgId}, 'Paper', 'paper', 'paper', '1.21.4', 'https://x/y.jar', 'sha256:dead', 21,
              ${2 * GiB}, 2000, 25570, now(), ${ownerId}, ${nodeId}, 'running')`;
});
afterAll(() => t.close());

const version = (id: string, file: string, sha: string) => ({
  id, project_id: "lp", name: id, version_number: id, version_type: "release", game_versions: ["1.21.4"], date_published: "2026-01-01T00:00:00Z",
  files: [{ url: `https://cdn.modrinth.com/data/lp/${file}`, filename: file, hashes: { sha512: sha }, primary: true }],
});

describe("plugin updates", () => {
  it("names SpigotMC jars safely", () => {
    expect(spigotFilename("Luck Perms! <v5>", "5.4.1", 28140)).toBe("Luck Perms v5-5.4.1.jar");
    expect(spigotFilename("***", "", 7)).toBe("spigot-7.jar");
  });

  it("recognises a Modrinth jar by hash, finds the update, and replaces the file when updating", async () => {
    const files = new Map([["LuckPerms-5.4.0.jar", OLD]]);
    const ops: { kind: string; params: Record<string, unknown> }[] = [];
    const runOp = (async (_r: Row, kind: string, params: Record<string, unknown>) => {
      ops.push({ kind, params });
      if (kind === "mc.plugins.list") return { plugins: [...files].map(([name, sha512]) => ({ name, size: 1000, modifiedUnixMs: 0, sha512 })) };
      if (kind === "mc.plugins.install") { files.set(params.filename as string, NEW); return { filename: params.filename, size: 1000 }; }
      if (kind === "mc.plugins.delete") { files.delete(params.filename as string); return { deleted: true }; }
      throw new Error(kind);
    }) as never;
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { "content-type": "application/json" } });
      if (url.endsWith("/v2/version_files")) return json({ [OLD]: version("v540", "LuckPerms-5.4.0.jar", OLD) });
      if (url.endsWith("/v2/version_files/update")) return json({ [OLD]: version("v541", "LuckPerms-5.4.1.jar", NEW) });
      if (url.includes("/v2/projects?")) return json([{ id: "lp", title: "LuckPerms", icon_url: "https://cdn.modrinth.com/data/lp/icon.webp" }]);
      if (url.includes("/v2/version/v541")) return json(version("v541", "LuckPerms-5.4.1.jar", NEW));
      return new Response("nope", { status: 404 });
    });
    try {
      const u = pluginUpdates(t.sql, runOp);
      const [row] = await t.sql<Row[]>`SELECT * FROM minecraft_servers WHERE id = ${serverId}`;
      const r = { ...row!, node_connected: true } as Row;
      const res = await u.check(r, null);
      expect(res).toMatchObject({ checked: 1, updates: 1, applied: [] });
      const [p] = await u.rows(serverId);
      expect(p).toMatchObject({ filename: "LuckPerms-5.4.0.jar", source: "modrinth", project_title: "LuckPerms", icon_url: "https://cdn.modrinth.com/data/lp/icon.webp", version_number: "v540", latest_version_number: "v541" });

      await t.sql`UPDATE mc_plugins SET auto_update = true WHERE server_id = ${serverId}`;
      const auto = await u.check(r, null, { applyAuto: true });
      expect(auto.applied).toEqual(["LuckPerms-5.4.1.jar"]);
      expect([...files.keys()]).toEqual(["LuckPerms-5.4.1.jar"]);
      const after = await u.rows(serverId);
      expect(after).toHaveLength(1);
      expect(after[0]).toMatchObject({ filename: "LuckPerms-5.4.1.jar", version_id: "v541", auto_update: true });
      expect(after[0]!.applied_at).not.toBeNull();
      expect(ops.find((o) => o.kind === "mc.plugins.install")?.params).toMatchObject({ dir: "plugins", checksum: `sha512:${NEW}` });
    } finally {
      fetchMock.mockRestore();
    }
  });
});
