#!/usr/bin/env node
/**
 * `lodestar` CLI.
 *   lodestar status | version
 *   lodestar release keygen --out <dir>                  create an Ed25519 release signing key
 *   lodestar release pack --key <private.pem> --version <x.y.z> [--channel stable|beta]
 *                         [--dist <dir with lodestar-agent.mjs + agent.proto>] [--notes "…"] [--out <file>]
 * Upload the packed file (and add the public key) under Nodes → Agent updates. API-token commands follow later.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createPackage, generateSigningKey, RELEASE_FILES, type Channel } from "./release-format.js";
const VERSION = "0.1.0";
const api = (process.env.LODESTAR_URL ?? "http://localhost:3000").replace(/\/$/, "");

const argv = process.argv.slice(2);
const flag = (n: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };

const commands: Record<string, () => Promise<number>> = {
  async release() {
    const sub = argv[1];
    if (sub === "keygen") {
      const out = flag("out") ?? ".";
      mkdirSync(out, { recursive: true });
      const priv = path.join(out, "lodestar-release.key");
      if (existsSync(priv)) { console.error(`${priv} already exists; refusing to overwrite a signing key.`); return 1; }
      const k = generateSigningKey();
      writeFileSync(priv, k.privateKeyPem, { mode: 0o600 });
      writeFileSync(path.join(out, "lodestar-release.pub"), k.publicKeyPem);
      console.log(`Key ID     ${k.keyId}`);
      console.log(`Private    ${priv}  (keep it offline; anyone with it can push code to your nodes)`);
      console.log(`Public     ${path.join(out, "lodestar-release.pub")}  (add it under Nodes → Agent updates)`);
      return 0;
    }
    if (sub === "pack") {
      const keyFile = flag("key"), version = flag("version");
      const channel = (flag("channel") ?? "stable") as Channel;
      const dist = flag("dist") ?? "apps/agent/dist";
      if (!keyFile || !version) { console.error("Usage: lodestar release pack --key <private.pem> --version <x.y.z> [--channel stable|beta] [--dist dir] [--notes text] [--out file]"); return 1; }
      if (channel !== "stable" && channel !== "beta") { console.error("--channel must be stable or beta"); return 1; }
      const files: Record<string, Buffer> = {};
      for (const f of RELEASE_FILES) {
        const p = path.join(dist, f);
        if (!existsSync(p)) { console.error(`Missing ${p}. Build the agent first (pnpm --filter @lodestar/agent build).`); return 1; }
        files[f] = readFileSync(p);
      }
      const embedded = /AGENT_VERSION = "([^"]+)"/.exec(files["lodestar-agent.mjs"]!.toString())?.[1];
      if (embedded && embedded !== version) { console.error(`The agent bundle reports version ${embedded}, not ${version}. Rebuild it, or pass --version ${embedded}.`); return 1; }
      const pkg = createPackage({ privateKeyPem: readFileSync(keyFile, "utf8"), version, channel, files, notes: flag("notes") });
      const out = flag("out") ?? `lodestar-agent-${version}.lodestar-release.json`;
      writeFileSync(out, JSON.stringify(pkg));
      console.log(`Signed ${version} (${channel}) with key ${pkg.keyId} → ${out}`);
      return 0;
    }
    console.error("Usage: lodestar release <keygen|pack> …");
    return 1;
  },
  async version() {
    console.log(`lodestar ${VERSION}`);
    return 0;
  },
  async status() {
    try {
      const res = await fetch(`${api}/api/v1/health`);
      const body = (await res.json()) as { status: string; version: string; checks: Record<string, string> };
      console.log(`Control plane  ${api}`);
      console.log(`Version        ${body.version}`);
      console.log(`Status         ${body.status}`);
      for (const [k, v] of Object.entries(body.checks)) console.log(`  ${k.padEnd(12)} ${v}`);
      return body.status === "ok" ? 0 : 1;
    } catch (err) {
      console.error(`Can't reach ${api}: ${(err as Error).message}`);
      return 1;
    }
  },
};

const cmd = process.argv[2] ?? "help";
if (!commands[cmd]) {
  console.log(`Usage: lodestar <command>\n\nCommands:\n  status            Check control plane health\n  version           Print CLI version\n  release keygen    Create a release signing key\n  release pack      Sign an agent build for auto-update\n\nSet LODESTAR_URL to point at your panel (default ${api}).`);
  process.exit(cmd === "help" || cmd === "--help" ? 0 : 1);
}
process.exit(await commands[cmd]!());
