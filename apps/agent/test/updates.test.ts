import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { compareVersions, createPackage, generateSigningKey, verifyPackage, type ReleasePackage } from "../src/release-format.js";
import { Updater } from "../src/updates.js";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const LAUNCHER = path.join(ROOT, "deploy/linux/arcten-agent-launcher.sh");
const key = generateSigningKey();
const other = generateSigningKey();
const files = (v: string) => ({ "arcten-agent.mjs": Buffer.from(`export const AGENT_VERSION = "${v}";\n`), "agent.proto": Buffer.from("syntax = \"proto3\";\n") });
const pkg = (v: string, over: Partial<Parameters<typeof createPackage>[0]> = {}) => createPackage({ privateKeyPem: key.privateKeyPem, version: v, channel: "stable", files: files(v), ...over });

describe("release format", () => {
  it("orders versions by semver, pre-releases before releases", () => {
    expect(compareVersions("0.5.1", "0.5.0")).toBeGreaterThan(0);
    expect(compareVersions("0.10.0", "0.9.9")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0", "1.0.0-rc.1")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0-rc.2", "1.0.0-rc.10")).toBeLessThan(0);
    expect(compareVersions("1.2.3", "1.2.3")).toBe(0);
  });

  it("verifies a signed package and returns the exact files", () => {
    const v = verifyPackage(pkg("0.5.1"), [key.publicKeyPem]);
    expect(v.manifest.version).toBe("0.5.1");
    expect(v.keyId).toBe(key.keyId);
    expect(v.files["arcten-agent.mjs"]!.toString()).toContain("0.5.1");
  });

  it("rejects untrusted keys, tampered code, tampered manifests and missing files", () => {
    expect(() => verifyPackage(pkg("0.5.1"), [other.publicKeyPem])).toThrow(/doesn't match any trusted/);
    expect(() => verifyPackage(pkg("0.5.1"), [])).toThrow(/No release signing keys/);
    const tamperedCode: ReleasePackage = { ...pkg("0.5.1") };
    tamperedCode.files = { ...tamperedCode.files, "arcten-agent.mjs": Buffer.from("process.exit(1)").toString("base64") };
    expect(() => verifyPackage(tamperedCode, [key.publicKeyPem])).toThrow(/doesn't match its signed checksum/);
    const p = pkg("0.5.1");
    const tamperedManifest = { ...p, manifest: p.manifest.replace("0.5.1", "9.9.9") };
    expect(() => verifyPackage(tamperedManifest, [key.publicKeyPem])).toThrow(/signature/);
    const missing = { ...p, files: { "arcten-agent.mjs": p.files["arcten-agent.mjs"]! } };
    expect(() => verifyPackage(missing, [key.publicKeyPem])).toThrow(/missing agent.proto/);
  });

  it("keeps byte-identical copies in the API, worker and CLI", () => {
    const canonical = readFileSync(path.join(ROOT, "apps/agent/src/release-format.ts"), "utf8");
    for (const p of ["apps/api/src/release-format.ts", "apps/worker/src/release-format.ts", "apps/cli/src/release-format.ts"]) {
      expect(readFileSync(path.join(ROOT, p), "utf8"), p).toBe(canonical);
    }
  });
});

describe("Updater", () => {
  const fresh = (version = "0.5.0", launcher = true) => {
    const dir = mkdtempSync(path.join(tmpdir(), "arcten-upd-"));
    writeFileSync(path.join(dir, "release-keys.json"), JSON.stringify([key.publicKeyPem]));
    return { dir, u: new Updater(dir, version, launcher ? { ARCTEN_AGENT_LAUNCHER: "1" } : {}) };
  };

  it("refuses to update without the launcher, an untrusted signature, or a downgrade", () => {
    expect(() => fresh("0.5.0", false).u.stage(pkg("0.5.1"))).toThrow(/launcher/);
    const { u } = fresh("0.5.1");
    expect(() => u.stage(pkg("0.5.1"))).toThrow(/already runs 0.5.1/);
    expect(() => u.stage(pkg("0.5.0"))).toThrow(/already runs/);
    expect(() => u.stage(createPackage({ privateKeyPem: other.privateKeyPem, version: "0.6.0", channel: "stable", files: files("0.6.0") }))).toThrow(/trusted/);
  });

  it("stages, flips current, and confirms", () => {
    const { dir, u } = fresh();
    expect(u.stage(pkg("0.5.1"))).toEqual({ version: "0.5.1", from: "0.5.0" });
    expect(readlinkSync(path.join(dir, "releases/current"))).toBe(path.join(dir, "releases/0.5.1"));
    expect(readFileSync(path.join(dir, "releases/previous"), "utf8")).toBe("builtin");
    const next = new Updater(dir, "0.5.1", { ARCTEN_AGENT_LAUNCHER: "1" });
    expect(next.pendingForMe()?.from).toBe("0.5.0");
    next.confirm();
    expect(next.pendingForMe()).toBeNull();
    expect(JSON.parse(readFileSync(path.join(dir, "releases/last-update.json"), "utf8"))).toMatchObject({ version: "0.5.1", from: "0.5.0" });
  });

  it("rolls itself back to the previous version and records why", () => {
    const { dir, u } = fresh();
    u.stage(pkg("0.5.1"));
    const v1 = new Updater(dir, "0.5.1", { ARCTEN_AGENT_LAUNCHER: "1" });
    v1.confirm();
    v1.stage(pkg("0.5.2"));
    const v2 = new Updater(dir, "0.5.2", { ARCTEN_AGENT_LAUNCHER: "1" });
    const rec = v2.rollback("Couldn't reconnect.");
    expect(rec).toMatchObject({ from: "0.5.2", to: "0.5.1", reason: "Couldn't reconnect." });
    expect(readlinkSync(path.join(dir, "releases/current"))).toBe(path.join(dir, "releases/0.5.1"));
    expect(v2.pendingForMe()).toBeNull();
    expect(new Updater(dir, "0.5.1").lastRollback()?.from).toBe("0.5.2");
  });

  it("pins keys on first use only, and accepts new keys only inside a trusted release", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "arcten-upd-"));
    const u = new Updater(dir, "0.5.0", { ARCTEN_AGENT_LAUNCHER: "1" });
    expect(u.pinIfNone([key.publicKeyPem])).toBe(true);
    expect(u.pinIfNone([other.publicKeyPem])).toBe(false); // a later welcome can't swap keys
    expect(u.trustedKeys()).toEqual([key.publicKeyPem]);
    u.stage(pkg("0.5.1", { addTrustedKeys: [other.publicKeyPem] }));
    expect(u.trustedKeys()).toEqual([key.publicKeyPem, other.publicKeyPem]);
  });
});

describe("launcher", () => {
  // A fake "node" that prints which bundle it was asked to run, and fails for bundles containing "BROKEN".
  const fakeNode = (dir: string) => {
    const p = path.join(dir, "fake-node.sh");
    writeFileSync(p, `#!/bin/sh\necho "RUN $1"\ngrep -q BROKEN "$1" && exit 1\nexit 0\n`, { mode: 0o755 });
    return p;
  };
  const run = (node: string, prefix: string, state: string) =>
    spawnSync("sh", [LAUNCHER, node, prefix, state], { encoding: "utf8" });

  it("runs the installed copy, then the updated one", () => {
    const base = mkdtempSync(path.join(tmpdir(), "arcten-launch-"));
    const prefix = path.join(base, "opt"), state = path.join(base, "state");
    mkdirSync(prefix); mkdirSync(path.join(state, "releases/0.5.1"), { recursive: true });
    writeFileSync(path.join(prefix, "arcten-agent.mjs"), "builtin");
    expect(run(fakeNode(base), prefix, state).stdout).toContain(`RUN ${prefix}/arcten-agent.mjs`);
    writeFileSync(path.join(state, "releases/0.5.1/arcten-agent.mjs"), "v0.5.1");
    writeFileSync(path.join(state, "releases/0.5.1/agent.proto"), "proto");
    execFileSync("ln", ["-s", path.join(state, "releases/0.5.1"), path.join(state, "releases/current")]);
    expect(run(fakeNode(base), prefix, state).stdout).toContain(`RUN ${state}/releases/current/arcten-agent.mjs`);
  });

  it("puts the previous version back after 3 failed starts of an unconfirmed update", () => {
    const base = mkdtempSync(path.join(tmpdir(), "arcten-launch-"));
    const prefix = path.join(base, "opt"), state = path.join(base, "state"), rel = path.join(state, "releases");
    mkdirSync(prefix); mkdirSync(path.join(rel, "0.5.1"), { recursive: true }); mkdirSync(path.join(rel, "0.5.2"));
    writeFileSync(path.join(prefix, "arcten-agent.mjs"), "builtin");
    writeFileSync(path.join(rel, "0.5.1/arcten-agent.mjs"), "good");
    writeFileSync(path.join(rel, "0.5.2/arcten-agent.mjs"), "BROKEN");
    for (const v of ["0.5.1", "0.5.2"]) writeFileSync(path.join(rel, v, "agent.proto"), "proto");
    execFileSync("ln", ["-s", path.join(rel, "0.5.2"), path.join(rel, "current")]);
    writeFileSync(path.join(rel, "previous"), path.join(rel, "0.5.1"));
    writeFileSync(path.join(rel, "pending.json"), JSON.stringify({ version: "0.5.2", from: "0.5.1", stagedAt: new Date().toISOString(), confirmWithinSeconds: 120 }));
    const node = fakeNode(base);
    for (let i = 0; i < 3; i++) expect(run(node, prefix, state).status).toBe(1); // broken version fails
    const fourth = run(node, prefix, state);
    expect(fourth.stderr).toMatch(/0\.5\.2 failed to start; rolled back to 0\.5\.1/);
    expect(fourth.stdout).toContain("RUN"); // now running the restored version
    expect(fourth.status).toBe(0);
    expect(readlinkSync(path.join(rel, "current"))).toBe(path.join(rel, "0.5.1"));
    expect(existsSync(path.join(rel, "pending.json"))).toBe(false);
    expect(JSON.parse(readFileSync(path.join(rel, "rolled-back.json"), "utf8"))).toMatchObject({ from: "0.5.2", to: "0.5.1" });
  });
});
