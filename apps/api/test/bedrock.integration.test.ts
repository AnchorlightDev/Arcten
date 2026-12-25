import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { answerPortChecks, client, NODE_SUPPORT, OWNER, setupTestApp } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let owner: ReturnType<typeof client>;
let orgId: string;
let projectId: string;

const base = () => `/api/v1/organizations/${orgId}`;
const GiB = 1024 ** 3;
const SHA = "a".repeat(64);

async function addNode(name: string) {
  const id = crypto.randomUUID();
  await t.sql`INSERT INTO nodes (id, name, roles, connection_state, facts, last_metrics, public_ip)
              VALUES (${id}, ${name}, ${["minecraft"]}, 'connected',
                      ${t.sql.json({ cpuCores: 8, memoryTotalBytes: 16 * GiB, ...NODE_SUPPORT } as never)}, ${t.sql.json({ diskFreeBytes: 200 * GiB } as never)}, '203.0.113.20')`;
  answerPortChecks(t, id);
  return id;
}

beforeAll(async () => {
  t = await setupTestApp();
  owner = client(t.app);
  orgId = (await owner.post("/api/v1/setup", { ...OWNER, bootstrapToken: t.bootstrapToken })).body.organizationId;
  projectId = (await owner.post(`${base()}/projects`, { name: "CfC" })).body.id;
  await addNode("mc-1");
});
afterAll(() => t.close());

const bedrockUrl = () => `${base()}/projects/${projectId}/minecraft/bedrock`;

describe("Bedrock hosting", () => {
  it("has a catalogue (empty until an admin fills it)", async () => {
    const r = await owner.get(`${base()}/minecraft/bedrock/catalogue`);
    expect(r.status).toBe(200);
    expect(r.body.image).toContain("ubuntu");
    expect(r.body.versions).toEqual([]);
  });

  it("creates a native Bedrock server from a custom download, on a UDP port", async () => {
    const r = await owner.post(bedrockUrl(), {
      name: "Bedrock Survival",
      customDownload: { url: "https://example.com/bedrock-server-1.20.81.02.zip", sha256: SHA },
      memoryBytes: 2 * GiB, cpuMillis: 2000,
      properties: { "server-name": "CfC Bedrock", "max-players": "20" },
      acceptEula: true,
    });
    expect(r.status).toBe(201);
    expect(r.body.edition).toBe("bedrock");
    expect(r.body.software).toBe("bedrock");
    expect(r.body.javaVersion).toBeNull();
    expect(r.body.softwareName).toBe("Bedrock Dedicated Server");

    // The game port is reserved on UDP.
    const [alloc] = await t.sql<{ protocol: string; port: number }[]>`SELECT protocol, port FROM port_allocations WHERE owner_id = ${r.body.id} AND owner_type = 'minecraft_server'`;
    expect(alloc!.protocol).toBe("udp");
    expect(alloc!.port).toBeGreaterThanOrEqual(19132);

    // It shows up in the shared server list with its edition.
    const list = await owner.get(`${base()}/minecraft/servers`);
    const found = list.body.items.find((x: { id: string }) => x.id === r.body.id);
    expect(found.edition).toBe("bedrock");
  });

  it("creates from a catalogued version and refuses an unknown one", async () => {
    await t.sql`INSERT INTO platform_settings (key, value) VALUES ('bedrock', ${t.sql.json({ image: "ubuntu:24.04", versions: { "1.20.0": { url: "https://example.com/bds-1.20.0.zip", sha256: SHA } }, portRangeStart: 19132, portRangeEnd: 19232 } as never)})`;

    const cat = await owner.get(`${base()}/minecraft/bedrock/catalogue`);
    expect(cat.body.versions).toContain("1.20.0");

    const ok = await owner.post(bedrockUrl(), { name: "Cat BR", version: "1.20.0", memoryBytes: 1 * GiB, cpuMillis: 1000, acceptEula: true });
    expect(ok.status).toBe(201);

    const bad = await owner.post(bedrockUrl(), { name: "No BR", version: "9.9.9", memoryBytes: 1 * GiB, cpuMillis: 1000, acceptEula: true });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("no_bedrock_download");
  });

  it("requires a version or a custom download", async () => {
    const r = await owner.post(bedrockUrl(), { name: "Nope", memoryBytes: 1 * GiB, cpuMillis: 1000, acceptEula: true });
    expect(r.status).toBe(400);
  });

  it("requires EULA acceptance", async () => {
    const r = await owner.post(bedrockUrl(), { name: "No Eula", version: "1.20.0", memoryBytes: 1 * GiB, cpuMillis: 1000 });
    expect(r.status).toBe(400);
  });
});
