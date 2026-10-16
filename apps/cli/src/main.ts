#!/usr/bin/env node
/**
 * `arcten` CLI. Tokens are issued after password + optional MFA verification,
 * stored hashed by the API, and kept in the user's local Arcten config.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { createPackage, generateSigningKey, RELEASE_FILES, type Channel } from "./release-format.js";

const VERSION = "0.1.0";
const argv = process.argv.slice(2);
const flag = (n: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
const configDir = path.join(homedir(), ".lodestar");
const configFile = path.join(configDir, "config.json");

interface CliConfig { url?: string; token?: string; tokenId?: string }
function readConfig(): CliConfig {
  try {
    const value = JSON.parse(readFileSync(configFile, "utf8")) as CliConfig;
    return value && typeof value === "object" ? value : {};
  } catch { return {}; }
}
function writeConfig(value: CliConfig) {
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(configDir, 0o700);
  const temp = `${configFile}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, configFile);
}
function baseUrl() {
  return (flag("url") ?? process.env.LODESTAR_URL ?? readConfig().url ?? "http://localhost:3000").replace(/\/$/, "");
}
function assertSecureUrl(url: string) {
  const parsed = new URL(url);
  const loopback = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !loopback) throw new Error("Use HTTPS for remote Arcten URLs so passwords and API tokens are not sent in clear text.");
}
function bearerToken() { return process.env.LODESTAR_TOKEN ?? readConfig().token; }

async function readJson<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => ({})) as T & { error?: { code?: string; message?: string } };
  if (!res.ok) {
    const message = body?.error?.message ?? `HTTP ${res.status}`;
    throw Object.assign(new Error(message), { status: res.status, code: body?.error?.code });
  }
  return body;
}

async function api<T>(resource: string, init: RequestInit = {}): Promise<T> {
  const token = bearerToken();
  if (!token) throw new Error("Not logged in. Run `arcten login` first.");
  assertSecureUrl(baseUrl());
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  headers.set("accept", "application/json");
  return readJson<T>(await fetch(`${baseUrl()}/api/v1${resource}`, { ...init, headers }));
}

async function promptLine(label: string) {
  const rl = createInterface({ input: stdin, output: stdout });
  try { return (await rl.question(label)).trim(); }
  finally { rl.close(); }
}

async function promptSecret(label: string) {
  if (!stdin.isTTY || typeof stdin.setRawMode !== "function") {
    throw new Error("Set LODESTAR_PASSWORD for non-interactive login; passwords are not read from piped input.");
  }
  stdout.write(label);
  stdin.setRawMode(true);
  stdin.resume();
  return new Promise<string>((resolve, reject) => {
    let value = "";
    const finish = (error?: Error) => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write("\n");
      if (error) reject(error); else resolve(value);
    };
    const onData = (chunk: Buffer | string) => {
      for (const char of chunk.toString("utf8")) {
        if (char === "\u0003") return finish(new Error("Login cancelled."));
        if (char === "\r" || char === "\n") return finish();
        if (char === "\u007f" || char === "\b") { value = value.slice(0, -1); continue; }
        if (char >= " ") value += char;
      }
    };
    stdin.on("data", onData);
  });
}

async function login() {
  const url = baseUrl();
  assertSecureUrl(url);
  const email = flag("email") ?? process.env.LODESTAR_EMAIL ?? await promptLine("Email: ");
  const password = process.env.LODESTAR_PASSWORD ?? await promptSecret("Password: ");
  const name = flag("name") ?? "Arcten CLI";
  let totp = process.env.LODESTAR_TOTP;
  let body: { id: string; token: string; expiresAt: string };
  for (;;) {
    const res = await fetch(`${url}/api/v1/auth/cli-token`, {
      method: "POST", headers: { "content-type": "application/json", "x-lodestar-csrf": "1" },
      body: JSON.stringify({ email, password, name, ...(totp ? { totp } : {}) }),
    });
    try { body = await readJson<typeof body>(res); break; }
    catch (err) {
      if ((err as { code?: string }).code === "mfa_required" && !totp) { totp = await promptLine("Authenticator code: "); continue; }
      throw err;
    }
  }
  const old = readConfig();
  writeConfig({ ...old, url, token: body.token, tokenId: body.id });
  console.log(`Logged in to ${url}. Token expires ${new Date(body.expiresAt).toLocaleString()}.`);
  console.log(`Credential saved to ${configFile}; it is shown only once by the API.`);
  return 0;
}

async function logout() {
  const saved = readConfig();
  if (!saved.token || !saved.tokenId) {
    console.log(process.env.LODESTAR_TOKEN ? "LODESTAR_TOKEN is set in the environment. Remove it there and revoke it from an authenticated session." : "No saved CLI login.");
    return 0;
  }
  await api(`/auth/api-tokens/${encodeURIComponent(saved.tokenId)}`, { method: "DELETE" });
  const { token: _token, tokenId: _tokenId, ...rest } = saved;
  writeConfig(rest);
  console.log("CLI token revoked and removed from local config.");
  return 0;
}

async function selectedOrganization() {
  const { organizations } = await api<{ organizations: { id: string; slug: string; name: string }[] }>("/auth/me");
  const wanted = flag("org");
  const org = wanted ? organizations.find((x) => x.id === wanted || x.slug === wanted) : organizations.length === 1 ? organizations[0] : undefined;
  if (!org) {
    if (!organizations.length) throw new Error("Your account has no organisations.");
    throw new Error(`Choose an organisation with --org <slug|id>: ${organizations.map((x) => x.slug).join(", ")}`);
  }
  return org;
}

async function projects() {
  if (argv[1] !== "list") throw new Error("Usage: arcten projects list [--org <slug|id>]");
  const org = await selectedOrganization();
  const result = await api<{ items: { name: string; slug: string; environment: string; id: string }[]; total: number }>(`/organizations/${org.id}/projects?limit=100`);
  console.log(`Projects · ${org.name}`);
  for (const p of result.items) console.log(`${p.name}\t${p.slug}\t${p.environment}\t${p.id}`);
  if (!result.items.length) console.log("No projects.");
  return 0;
}

async function services() {
  const subcommand = argv[1];
  if (subcommand === "deploy" || subcommand === "restart") {
    const serviceId = argv[2];
    if (!serviceId) throw new Error(`Usage: arcten services ${subcommand} <service-id> [--org <slug|id>]`);
    const org = await selectedOrganization();
    const path = `/organizations/${org.id}/services/${encodeURIComponent(serviceId)}`;
    if (subcommand === "deploy") {
      const result = await api<{ id: string; number: number; status: string }>(`${path}/deployments`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      console.log(`Deployment ${result.number} queued (${result.id}, ${result.status}).`);
    } else {
      const result = await api<{ operationId: string }>(`${path}/actions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "restart" }) });
      console.log(`Restart queued (${result.operationId}).`);
    }
    return 0;
  }
  if (subcommand !== "list") throw new Error("Usage: arcten services <list|deploy|restart> …");
  const org = await selectedOrganization();
  const query = new URLSearchParams();
  if (flag("project")) query.set("projectId", flag("project")!);
  const suffix = query.size ? `?${query}` : "";
  const result = await api<{ items: { id: string; name: string; slug: string; status: string; kind: string; node: { name: string } | null }[] }>(`/organizations/${org.id}/services${suffix}`);
  console.log(`Services · ${org.name}`);
  for (const s of result.items) console.log(`${s.name}\t${s.kind}\t${s.status}\t${s.node?.name ?? "unplaced"}\t${s.slug}\t${s.id}`);
  if (!result.items.length) console.log("No services.");
  return 0;
}

async function databases() {
  if (argv[1] !== "list") throw new Error("Usage: arcten databases list [--org <slug|id>]");
  const org = await selectedOrganization();
  const result = await api<{ items: { id: string; name: string; engineName: string; version: string; status: string; node: { name: string } | null; address: string | null }[] }>("/organizations/" + org.id + "/databases");
  console.log("Databases · " + org.name);
  for (const item of result.items) console.log([item.name, item.engineName, item.version, item.status, item.node?.name ?? "unplaced", item.address ?? "", item.id].join("\t"));
  if (!result.items.length) console.log("No databases.");
  return 0;
}

async function minecraft() {
  if (argv[1] !== "list") throw new Error("Usage: arcten minecraft list [--org <slug|id>]");
  const org = await selectedOrganization();
  const result = await api<{ items: { id: string; name: string; kind: string; edition: string; softwareName: string; version: string; status: string; node: { name: string } | null; address: string | null; playersOnline: number | null; playersMax: number | null }[] }>("/organizations/" + org.id + "/minecraft/servers");
  console.log("Minecraft servers · " + org.name);
  for (const item of result.items) console.log([item.name, item.kind, item.edition, item.softwareName, item.version, item.status, item.node?.name ?? "unplaced", item.address ?? "", item.playersOnline == null ? "" : item.playersOnline + "/" + (item.playersMax ?? "?"), item.id].join("\t"));
  if (!result.items.length) console.log("No Minecraft servers.");
  return 0;
}

async function networks() {
  if (argv[1] !== "list") throw new Error("Usage: arcten networks list [--org <slug|id>]");
  const org = await selectedOrganization();
  const result = await api<{ items: { id: string; name: string; node: { name: string }; address: string | null; playersOnline: number | null; backends: { name: string }[] }[] }>("/organizations/" + org.id + "/minecraft/networks");
  console.log("Minecraft networks · " + org.name);
  for (const item of result.items) console.log([item.name, item.node.name, item.address ?? "", item.playersOnline ?? "", item.backends.map((server) => server.name).join(","), item.id].join("\t"));
  if (!result.items.length) console.log("No Minecraft networks.");
  return 0;
}

async function backups() {
  if (argv[1] !== "list") throw new Error("Usage: arcten backups list [--org <slug|id>]");
  const org = await selectedOrganization();
  const [minecraft, databases] = await Promise.all([
    api<{ items: { backupId: string; serverName: string; edition: string; sizeBytes: number | null; createdAt: string }[] }>("/organizations/" + org.id + "/minecraft-backups"),
    api<{ items: { backupId: string; databaseName: string; engine: string; sizeBytes: number | null; createdAt: string }[] }>("/organizations/" + org.id + "/database-backups"),
  ]);
  console.log("Off-node backups · " + org.name);
  for (const item of minecraft.items) console.log(["minecraft", item.serverName, item.edition, item.sizeBytes ?? "", item.createdAt, item.backupId].join("\t"));
  for (const item of databases.items) console.log(["database", item.databaseName, item.engine, item.sizeBytes ?? "", item.createdAt, item.backupId].join("\t"));
  if (!minecraft.items.length && !databases.items.length) console.log("No off-node backups.");
  return 0;
}

async function nodes() {
  if (argv[1] !== "list") throw new Error("Usage: arcten nodes list");
  const result = await api<{ items: { name: string; status: string; publicIp: string | null; roles: string[]; agentVersion: string | null }[] }>("/nodes");
  console.log("Nodes");
  for (const n of result.items) console.log(`${n.name}\t${n.status}\t${n.roles.join(",")}\t${n.publicIp ?? "no public IP"}\t${n.agentVersion ?? "agent pending"}`);
  if (!result.items.length) console.log("No nodes.");
  return 0;
}

const commands: Record<string, () => Promise<number>> = {
  login,
  logout,
  projects,
  services,
  databases,
  minecraft,
  networks,
  backups,
  nodes,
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
      if (!keyFile || !version) { console.error("Usage: arcten release pack --key <private.pem> --version <x.y.z> [--channel stable|beta] [--dist dir] [--notes text] [--out file]"); return 1; }
      if (channel !== "stable" && channel !== "beta") { console.error("--channel must be stable or beta"); return 1; }
      const files: Record<string, Buffer> = {};
      for (const f of RELEASE_FILES) {
        const p = path.join(dist, f);
        if (!existsSync(p)) { console.error(`Missing ${p}. Build the agent first.`); return 1; }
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
    console.error("Usage: arcten release <keygen|pack> …");
    return 1;
  },
  async version() { console.log(`arcten ${VERSION}`); return 0; },
  async status() {
    const url = baseUrl();
    try {
      const body = await readJson<{ status: string; version: string; checks: Record<string, string> }>(await fetch(`${url}/api/v1/health`));
      console.log(`Control plane  ${url}`);
      console.log(`Version        ${body.version}`);
      console.log(`Status         ${body.status}`);
      for (const [k, v] of Object.entries(body.checks)) console.log(`  ${k.padEnd(12)} ${v}`);
      return body.status === "ok" ? 0 : 1;
    } catch (err) { console.error(`Can't reach ${url}: ${(err as Error).message}`); return 1; }
  },
};

const cmd = argv[0] ?? "help";
if (!commands[cmd]) {
  console.log(`Usage: arcten <command>\n\nCommands:\n  login                    Sign in and create a 90-day API token\n  logout                   Revoke the saved API token\n  status                   Check control plane health\n  projects list            List projects\n  services list            List services\n  services deploy <id>     Deploy latest source\n  services restart <id>    Restart a service\n  databases list           List managed databases\n  minecraft list           List Minecraft servers\n  networks list            List Minecraft networks\n  backups list             List off-node backups\n  nodes list               List nodes (platform role required)\n  version                  Print CLI version\n  release keygen           Create a release signing key\n  release pack             Sign an agent build for auto-update\n\nUse --org <slug|id> when your account has multiple organisations.\nSet LODESTAR_URL to point at your panel (default ${baseUrl()}). Set LODESTAR_TOKEN to use a token without saving it locally.`);
  process.exit(cmd === "help" || cmd === "--help" ? 0 : 1);
}
try { process.exit(await commands[cmd]!()); }
catch (err) { console.error(`arcten ${cmd}: ${(err as Error).message}`); process.exit(1); }
