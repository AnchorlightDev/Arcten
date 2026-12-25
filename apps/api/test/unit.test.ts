import { describe, expect, it } from "vitest";
import { parsePeerIp, reachableIp } from "../src/http.js";
import { modrinthLoaders, pluginDir, supportsPlugins } from "../src/modrinth.js";
import { can, canAssignRole, permissionsOf } from "../src/rbac.js";
import { hashPassword, hashToken, newToken, slugify, verifyPassword, SLUG_RE } from "../src/security.js";
import { loadConfig } from "../src/config.js";

describe("modrinth mapping", () => {
  it("maps software to the right directory, loaders and plugin support", () => {
    expect(pluginDir("paper")).toBe("plugins");
    expect(pluginDir("fabric")).toBe("mods");
    expect(pluginDir("neoforge")).toBe("mods");
    expect(modrinthLoaders("purpur")).toContain("paper");
    expect(modrinthLoaders("velocity")).toEqual(["velocity"]);
    expect(modrinthLoaders("fabric")).toEqual(["fabric"]);
    expect(supportsPlugins("vanilla")).toBe(false);
    expect(supportsPlugins("paper")).toBe(true);
  });
});

describe("public IP detection", () => {
  it("keeps routable addresses (incl. LAN) and drops loopback/unspecified", () => {
    expect(reachableIp("203.0.113.10")).toBe("203.0.113.10");
    expect(reachableIp("192.168.1.50")).toBe("192.168.1.50");
    expect(reachableIp("::ffff:203.0.113.10")).toBe("203.0.113.10");
    expect(reachableIp("127.0.0.1")).toBeNull();
    expect(reachableIp("::1")).toBeNull();
    expect(reachableIp("0.0.0.0")).toBeNull();
    expect(reachableIp(null)).toBeNull();
  });
  it("parses gRPC peer strings", () => {
    expect(parsePeerIp("ipv4:203.0.113.10:54321")).toBe("203.0.113.10");
    expect(parsePeerIp("ipv6:[2001:db8::1]:443")).toBe("2001:db8::1");
    expect(parsePeerIp("ipv6:[::1]:443")).toBeNull();
    expect(parsePeerIp(undefined)).toBeNull();
  });
});

describe("password hashing", () => {
  it("produces Argon2id hashes that verify", async () => {
    const h = await hashPassword("a long enough password");
    expect(h.startsWith("$argon2id$")).toBe(true);
    expect(await verifyPassword(h, "a long enough password")).toBe(true);
    expect(await verifyPassword(h, "wrong password entirely")).toBe(false);
  });
  it("salts every hash", async () => {
    expect(await hashPassword("same password here")).not.toEqual(await hashPassword("same password here"));
  });
  it("treats malformed hashes as a failed verification, not a crash", async () => {
    expect(await verifyPassword("not-a-hash", "x")).toBe(false);
  });
});

describe("tokens", () => {
  it("are prefixed, high-entropy and hashed with SHA-256", () => {
    const a = newToken("lss_");
    const b = newToken("lss_");
    expect(a.raw).toMatch(/^lss_[A-Za-z0-9_-]{43}$/);
    expect(a.raw).not.toEqual(b.raw);
    expect(a.hash.equals(hashToken(a.raw))).toBe(true);
    expect(a.hash.length).toBe(32);
  });
});

describe("slugify", () => {
  it.each([
    ["Crafting For Christ", "crafting-for-christ"],
    ["  Anchorlight — Web  ", "anchorlight-web"],
    ["Ünïcödé Project", "unicode-project"],
    ["---", ""],
  ])("%s → %s", (input, out) => {
    expect(slugify(input)).toBe(out);
    if (out) expect(SLUG_RE.test(out)).toBe(true);
  });
  it("caps length without leaving a trailing hyphen", () => {
    const s = slugify("a".repeat(47) + " b");
    expect(s.length).toBeLessThanOrEqual(48);
    expect(s.endsWith("-")).toBe(false);
  });
});

describe("RBAC", () => {
  const viewer = { platformRole: "none" as const, orgRole: "viewer" as const };
  const dev = { platformRole: "none" as const, orgRole: "developer" as const };
  const op = { platformRole: "none" as const, orgRole: "operator" as const };
  const orgAdmin = { platformRole: "none" as const, orgRole: "org_admin" as const };
  const outsider = { platformRole: "none" as const, orgRole: null };
  const platformAdmin = { platformRole: "admin" as const, orgRole: null };

  it("lets developers deploy but not reveal secrets or delete databases", () => {
    expect(can(dev, "service.deploy")).toBe(true);
    expect(can(dev, "secret.reveal")).toBe(false);
    expect(can(dev, "database.delete")).toBe(false);
  });
  it("keeps viewers read-only", () => {
    expect(permissionsOf(viewer)).toEqual(["org.read", "project.read", "providers.view", "migrations.view"]);
  });
  it("gives outsiders nothing", () => {
    expect(permissionsOf(outsider)).toEqual([]);
  });
  it("reserves node management for platform roles", () => {
    expect(can(orgAdmin, "node.manage")).toBe(false);
    expect(can(platformAdmin, "node.manage")).toBe(true);
  });
  it("stops operators managing members", () => {
    expect(can(op, "org.members.manage")).toBe(false);
    expect(canAssignRole(op, "viewer")).toBe(false);
    expect(canAssignRole(orgAdmin, "org_admin")).toBe(true);
  });
});

describe("config", () => {
  it("refuses insecure production cookies", () => {
    expect(() =>
      loadConfig({ ARCTEN_ENV: "production", ARCTEN_DATABASE_URL: "postgres://x:y@db/z", ARCTEN_COOKIE_SECURE: "false" } as NodeJS.ProcessEnv),
    ).toThrow(/COOKIE_SECURE/);
  });
  it("refuses development credentials in production", () => {
    expect(() =>
      loadConfig({ ARCTEN_ENV: "production", ARCTEN_DATABASE_URL: "postgres://arcten:arcten_dev@db/z" } as NodeJS.ProcessEnv),
    ).toThrow(/development database credentials/);
  });
  it("requires a database URL", () => {
    expect(() => loadConfig({} as NodeJS.ProcessEnv)).toThrow(/ARCTEN_DATABASE_URL/);
  });
});
