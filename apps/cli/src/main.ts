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

const VERSION = "1.4.0";
const argv = process.argv.slice(2);
const flag = (n: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
const configDir = path.join(homedir(), ".arcten");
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
  return (flag("url") ?? process.env.ARCTEN_URL ?? readConfig().url ?? "http://localhost:3000").replace(/\/$/, "");
}
function assertSecureUrl(url: string) {
  const parsed = new URL(url);
  const loopback = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !loopback) throw new Error("Use HTTPS for remote Arcten URLs so passwords and API tokens are not sent in clear text.");
}
function bearerToken() { return process.env.ARCTEN_TOKEN ?? readConfig().token; }

function parseGiBFlag(raw: string, name: string): number {
  if (!/^\d+(?:\.\d+)?$/.test(raw)) throw new Error(`${name} must be a decimal number from 0.0625 to 1024 GiB.`);
  const gib = Number(raw);
  if (!Number.isFinite(gib) || gib < 0.0625 || gib > 1024) throw new Error(`${name} must be from 0.0625 to 1024 GiB.`);
  return Math.round(gib * 1024 ** 3);
}

function parseInodeLimit(raw: string): number {
  if (!/^\d+$/.test(raw) || Number(raw) < 1000 || Number(raw) > 10_000_000) throw new Error("--inode-limit must be a whole number from 1000 to 10000000.");
  return Number(raw);
}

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

async function apiText(resource: string): Promise<string> {
  const token = bearerToken();
  if (!token) throw new Error("Not logged in. Run `arcten login` first.");
  assertSecureUrl(baseUrl());
  const res = await fetch(`${baseUrl()}/api/v1${resource}`, {
    headers: { authorization: `Bearer ${token}`, accept: "text/plain" },
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({})) as { error?: { message?: string } };
    throw new Error(body.error?.message ?? `HTTP ${res.status}`);
  }
  return res.text();
}

async function promptLine(label: string) {
  const rl = createInterface({ input: stdin, output: stdout });
  try { return (await rl.question(label)).trim(); }
  finally { rl.close(); }
}

async function promptSecret(label: string) {
  if (!stdin.isTTY || typeof stdin.setRawMode !== "function") {
    throw new Error("Set ARCTEN_PASSWORD for non-interactive login; passwords are not read from piped input.");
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
  const email = flag("email") ?? process.env.ARCTEN_EMAIL ?? await promptLine("Email: ");
  const password = process.env.ARCTEN_PASSWORD ?? await promptSecret("Password: ");
  const name = flag("name") ?? "Arcten CLI";
  let organization = flag("org");
  if (!organization) {
    if (!stdin.isTTY) throw new Error("Use `arcten login --org <slug|id>` for non-interactive sign-in.");
    organization = await promptLine("Organisation slug or ID: ");
  }
  const scopes = (flag("scopes") ?? "org.read,project.read,service.view,service.metrics.view,service.logs.view")
    .split(",").map((scope) => scope.trim()).filter(Boolean);
  let totp = process.env.ARCTEN_TOTP;
  let body: { id: string; token: string; expiresAt: string };
  for (;;) {
    const res = await fetch(`${url}/api/v1/auth/cli-token`, {
      method: "POST", headers: { "content-type": "application/json", "x-arcten-csrf": "1" },
      body: JSON.stringify({ email, password, name, organization, scopes, ...(totp ? { totp } : {}) }),
    });
    try { body = await readJson<typeof body>(res); break; }
    catch (err) {
      if ((err as { code?: string }).code === "mfa_required" && !totp) { totp = await promptLine("Authenticator code: "); continue; }
      throw err;
    }
  }
  const old = readConfig();
  writeConfig({ ...old, url, token: body.token, tokenId: body.id });
  console.log(`Logged in to ${url} for ${organization}. Token expires ${new Date(body.expiresAt).toLocaleString()}.`);
  console.log(`Token scopes: ${scopes.join(", ")}`);
  console.log(`Credential saved to ${configFile}; it is shown only once by the API.`);
  return 0;
}

async function logout() {
  const saved = readConfig();
  if (!saved.token || !saved.tokenId) {
    console.log(process.env.ARCTEN_TOKEN ? "ARCTEN_TOKEN is set in the environment. Remove it there and revoke it from an authenticated session." : "No saved CLI login.");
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
  if (subcommand === "failover") {
    const action = argv[2];
    const serviceId = argv[3];
    if (!serviceId || !["status", "on", "off", "retry"].includes(action ?? "")) {
      throw new Error("Usage: arcten services failover <status|on|off|retry> <service-id> [--delay-minutes 1-60]");
    }
    const org = await selectedOrganization();
    const endpoint = `/organizations/${org.id}/services/${encodeURIComponent(serviceId)}/failover`;
    if (action === "status") {
      const result = await api<{ enabled: boolean; delayMinutes: number; eligible: boolean; reasons: string[]; attempts: { status: string; stage: string; sourceNode: string | null; targetNode: string | null; error: string | null; startedAt: string }[] }>(endpoint);
      console.log(`Cold failover · ${serviceId} · ${result.enabled ? "enabled" : "disabled"} · ${result.delayMinutes} minute delay · ${result.eligible ? "eligible" : "not eligible"}`);
      for (const reason of result.reasons) console.log(`  blocked: ${reason}`);
      for (const attempt of result.attempts) console.log(`  ${attempt.startedAt}\t${attempt.status}\t${attempt.stage}\t${attempt.sourceNode ?? "?"} → ${attempt.targetNode ?? "?"}${attempt.error ? `\t${attempt.error}` : ""}`);
      if (!result.attempts.length) console.log("No failover attempts.");
      return 0;
    }
    if (action === "retry") {
      await api<{ queued: boolean }>(`${endpoint}/retry`, { method: "POST" });
      console.log(`Cold failover retry requested for ${serviceId}. Check status for the recorded result.`);
      return 0;
    }
    const current = await api<{ delayMinutes: number }>(endpoint);
    const rawDelay = flag("delay-minutes") ?? String(current.delayMinutes);
    if (!/^\d+$/.test(rawDelay) || Number(rawDelay) < 1 || Number(rawDelay) > 60) throw new Error("--delay-minutes must be a number from 1 to 60.");
    const result = await api<{ enabled: boolean; delayMinutes: number }>(endpoint, {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: action === "on", delayMinutes: Number(rawDelay) }),
    });
    console.log(`Cold failover ${result.enabled ? "enabled" : "disabled"} for ${serviceId} (${result.delayMinutes} minute delay).`);
    return 0;
  }
  if (subcommand === "domains") {
    const action = argv[2];
    const serviceId = argv[3];
    if (!serviceId || !["list", "add", "remove", "verify"].includes(action ?? "")) {
      throw new Error("Usage: arcten services domains <list|add|remove|verify> <service-id> [domain-id] [--hostname host] [--http-only] [--redirect-to host]");
    }
    const org = await selectedOrganization();
    const endpoint = `/organizations/${org.id}/services/${encodeURIComponent(serviceId)}/domains`;
    if (action === "list") {
      const result = await api<{ items: { id: string; hostname: string; https: boolean; redirectTo: string | null; dnsStatus: string; dnsDetail: string | null; dnsCheckedAt: string | null; expectedIp: string | null }[] }>(endpoint);
      console.log(`Domains · ${serviceId}`);
      for (const domain of result.items) console.log(`${domain.hostname}\t${domain.https ? "HTTPS" : "HTTP"}\tDNS ${domain.dnsStatus}${domain.expectedIp ? ` → ${domain.expectedIp}` : ""}${domain.redirectTo ? `\tredirect → ${domain.redirectTo}` : ""}\t${domain.dnsDetail ?? ""}\t${domain.id}`);
      if (!result.items.length) console.log("No custom domains.");
      return 0;
    }
    if (action === "add") {
      const hostname = flag("hostname");
      if (!hostname) throw new Error("Usage: arcten services domains add <service-id> --hostname <domain> [--http-only] [--redirect-to <domain>]");
      const result = await api<{ id: string; hostname: string; https: boolean; dnsStatus: string; expectedIp: string | null }>(endpoint, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ hostname, https: !argv.includes("--http-only"), redirectTo: flag("redirect-to") ?? null }),
      });
      console.log(`${result.hostname} added (${result.https ? "HTTPS" : "HTTP"}, DNS ${result.dnsStatus})${result.expectedIp ? `; point DNS to ${result.expectedIp}` : ""}. Domain ID: ${result.id}`);
      return 0;
    }
    const domainId = argv[4];
    if (!domainId) throw new Error(`Usage: arcten services domains ${action} <service-id> <domain-id>`);
    if (action === "remove") {
      await api(`${endpoint}/${encodeURIComponent(domainId)}`, { method: "DELETE" });
      console.log(`Domain ${domainId} removed from service ${serviceId}.`);
      return 0;
    }
    const result = await api<{ hostname: string; dnsStatus: string; dnsDetail: string | null; expectedIp: string | null }>(`${endpoint}/${encodeURIComponent(domainId)}/verify`, { method: "POST" });
    console.log(`${result.hostname}: DNS ${result.dnsStatus}${result.expectedIp ? `; expected ${result.expectedIp}` : ""}${result.dnsDetail ? `; ${result.dnsDetail}` : ""}`);
    return 0;
  }
  if (subcommand === "sftp") {
    const action = argv[2];
    const serviceId = argv[3];
    if (!serviceId || !["targets", "list", "create", "revoke", "volume-list", "volume-create", "volume-revoke"].includes(action ?? "")) {
      throw new Error("Usage: arcten services sftp <targets|list|create|revoke|volume-list|volume-create|volume-revoke> <service-id> [schedule-id|credential-id] [fields]");
    }
    const org = await selectedOrganization();
    const serviceEndpoint = `/organizations/${org.id}/services/${encodeURIComponent(serviceId)}`;
    if (action === "targets") {
      const result = await api<{ items: { id: string; name: string; mountPath: string }[]; persistentVolume: { mountPath: string } | null }>(`${serviceEndpoint}/sftp-targets`);
      console.log(`Persistent SFTP targets · ${serviceId}`);
      if (result.persistentVolume) console.log(`Service volume\t${result.persistentVolume.mountPath}\t(use volume-list/volume-create)`);
      for (const target of result.items) console.log(`${target.name}\t${target.mountPath}\t${target.id}`);
      if (!result.items.length) console.log("No scheduled workloads have a persistent data mount.");
      return 0;
    }
    if (action?.startsWith("volume-")) {
      const endpoint = `${serviceEndpoint}/sftp-volume`;
      if (action === "volume-list") {
        const result = await api<{
          host: string | null; port: number | null; fingerprint: string | null; nodeOnline: boolean; mountPath: string;
          credentials: { id: string; label: string; username: string; readOnly: boolean; hasPassword: boolean; keyCount: number; expiresAt: string | null; lastUsedAt: string | null }[];
          sessions: { username: string; remoteIp: string | null; startedAt: string }[];
        }>(endpoint);
        console.log(`SFTP · service volume · ${result.nodeOnline ? "node online" : "node offline"}`);
        console.log(`Endpoint\t${result.host ?? "unavailable"}${result.port ? `:${result.port}` : ""}`);
        console.log(`Host key\t${result.fingerprint ?? "unavailable"}`);
        console.log(`Persistent path\t${result.mountPath}`);
        for (const credential of result.credentials) console.log(`${credential.label || credential.username}\t${credential.username}\t${credential.readOnly ? "read-only" : "read-write"}\t${credential.hasPassword ? "password" : "no password"}\t${credential.keyCount} keys\t${credential.expiresAt ? `expires ${credential.expiresAt}` : "no expiry"}\t${credential.id}`);
        if (!result.credentials.length) console.log("No SFTP credentials.");
        for (const session of result.sessions) console.log(`Session\t${session.username}\t${session.remoteIp ?? "unknown address"}\t${session.startedAt}`);
        return 0;
      }
      if (action === "volume-create") {
        const label = flag("label") ?? "";
        const publicKeyPath = flag("public-key");
        const publicKeys = publicKeyPath ? [readFileSync(publicKeyPath, "utf8").trim()] : [];
        const expiresRaw = flag("expires-days");
        if (expiresRaw && (!/^\d+$/.test(expiresRaw) || Number(expiresRaw) < 1 || Number(expiresRaw) > 365)) throw new Error("--expires-days must be a whole number from 1 to 365.");
        if (publicKeys.some((key) => !key)) throw new Error("--public-key must name a non-empty OpenSSH public key file.");
        const connection = await api<{ host: string | null; port: number | null; fingerprint: string | null }>(endpoint);
        const result = await api<{ id: string; username: string; password: string }>(`${endpoint}/credentials`, { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ label, readOnly: argv.includes("--read-only"), publicKeys, ...(expiresRaw ? { expiresInDays: Number(expiresRaw) } : {}) }) });
        console.log("SFTP credential created. The password is shown once:");
        console.log(`Endpoint\t${connection.host ?? "unavailable"}${connection.port ? `:${connection.port}` : ""}`);
        console.log(`Host key\t${connection.fingerprint ?? "unavailable"}`);
        console.log(`Username\t${result.username}\nPassword\t${result.password}\nCredential ID\t${result.id}`);
        return 0;
      }
      const credentialId = argv[4];
      if (!credentialId || !argv.includes("--confirm")) throw new Error("Usage: arcten services sftp volume-revoke <service-id> <credential-id> --confirm");
      const result = await api<{ status?: string; operationId?: string }>(`${endpoint}/credentials/${encodeURIComponent(credentialId)}`, { method: "DELETE" });
      console.log(result.status === "revocation_pending" ? `Credential revocation queued (${result.operationId}).` : `SFTP credential ${credentialId} revoked.`);
      return 0;
    }
    const scheduleId = argv[4];
    if (!scheduleId) throw new Error(`Usage: arcten services sftp ${action} ${serviceId} <schedule-id> [fields]`);
    const endpoint = `${serviceEndpoint}/schedules/${encodeURIComponent(scheduleId)}/sftp`;
    if (action === "list") {
      const result = await api<{
        host: string | null; port: number | null; fingerprint: string | null; nodeOnline: boolean;
        mountPath: string; scheduleName: string;
        credentials: { id: string; label: string; username: string; readOnly: boolean; hasPassword: boolean; keyCount: number; expiresAt: string | null; lastUsedAt: string | null; createdAt: string }[];
        sessions: { username: string; remoteIp: string | null; startedAt: string }[];
      }>(endpoint);
      console.log(`SFTP · ${result.scheduleName} · ${result.nodeOnline ? "node online" : "node offline"}`);
      console.log(`Endpoint\t${result.host ?? "unavailable"}${result.port ? `:${result.port}` : ""}`);
      console.log(`Host key\t${result.fingerprint ?? "unavailable"}`);
      console.log(`Persistent path\t${result.mountPath}`);
      for (const credential of result.credentials) {
        console.log(`${credential.label || credential.username}\t${credential.username}\t${credential.readOnly ? "read-only" : "read-write"}\t${credential.hasPassword ? "password" : "no password"}\t${credential.keyCount} keys\t${credential.expiresAt ? `expires ${credential.expiresAt}` : "no expiry"}\t${credential.id}`);
      }
      if (!result.credentials.length) console.log("No SFTP credentials.");
      if (result.sessions.length) {
        console.log("Active sessions");
        for (const session of result.sessions) console.log(`${session.username}\t${session.remoteIp ?? "unknown address"}\t${session.startedAt}`);
      }
      return 0;
    }
    if (action === "create") {
      const label = flag("label") ?? "";
      const publicKeyPath = flag("public-key");
      const publicKeys = publicKeyPath ? [readFileSync(publicKeyPath, "utf8").trim()] : [];
      const expiresRaw = flag("expires-days");
      if (expiresRaw && (!/^\d+$/.test(expiresRaw) || Number(expiresRaw) < 1 || Number(expiresRaw) > 365)) {
        throw new Error("--expires-days must be a whole number from 1 to 365.");
      }
      if (publicKeys.some((key) => !key)) throw new Error("--public-key must name a non-empty OpenSSH public key file.");
      const connection = await api<{ host: string | null; port: number | null; fingerprint: string | null }>(endpoint);
      const result = await api<{ id: string; username: string; password: string }>(endpoint + "/credentials", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ label, readOnly: argv.includes("--read-only"), publicKeys, ...(expiresRaw ? { expiresInDays: Number(expiresRaw) } : {}) }),
      });
      console.log("SFTP credential created. The password is shown once:");
      console.log(`Endpoint\t${connection.host ?? "unavailable"}${connection.port ? `:${connection.port}` : ""}`);
      console.log(`Host key\t${connection.fingerprint ?? "unavailable"}`);
      console.log(`Username\t${result.username}`);
      console.log(`Password\t${result.password}`);
      console.log(`Credential ID\t${result.id}`);
      return 0;
    }
    const credentialId = argv[5];
    if (!credentialId || !argv.includes("--confirm")) {
      throw new Error("Usage: arcten services sftp revoke <service-id> <schedule-id> <credential-id> --confirm");
    }
    const result = await api<{ status?: string; operationId?: string }>(`${endpoint}/credentials/${encodeURIComponent(credentialId)}`, { method: "DELETE" });
    console.log(result.status === "revocation_pending" ? `Credential revocation queued (${result.operationId}).` : `SFTP credential ${credentialId} revoked.`);
    return 0;
  }
  if (subcommand === "ports") {
    const action = argv[2];
    const serviceId = argv[3];
    if (!serviceId || !["list", "add", "release"].includes(action ?? "")) throw new Error("Usage: arcten services ports <list|add|release> <service-id> [fields]");
    const org = await selectedOrganization();
    const endpoint = `/organizations/${org.id}/services/${encodeURIComponent(serviceId)}/ports`;
    if (action === "list") {
      const result = await api<{ ports: { id: string; label: string; protocol: string; hostPort: number; containerPort: number; exposure: string; pendingDelete: boolean }[] }>(endpoint);
      console.log(`Service ports · ${serviceId}`);
      for (const port of result.ports) console.log(`${port.protocol.toUpperCase()}\t${port.hostPort} → ${port.containerPort}\t${port.exposure}${port.pendingDelete ? " · release pending" : ""}\t${port.label}\t${port.id}`);
      if (!result.ports.length) console.log("No additional ports.");
      return 0;
    }
    if (action === "release") {
      const portId = argv[4];
      if (!portId) throw new Error("Usage: arcten services ports release <service-id> <port-id>");
      const result = await api<{ deploymentId: string | null }>(`${endpoint}/${encodeURIComponent(portId)}`, { method: "DELETE" });
      console.log(`Port release queued${result.deploymentId ? ` in deployment ${result.deploymentId}` : ""}. The reservation remains until deployment succeeds.`);
      return 0;
    }
    const containerRaw = flag("container-port");
    const hostRaw = flag("host-port");
    const protocol = flag("protocol") ?? "tcp";
    const exposure = flag("exposure") ?? "private";
    if (!containerRaw || !/^\d+$/.test(containerRaw) || (hostRaw && !/^\d+$/.test(hostRaw)) || !["tcp", "udp"].includes(protocol) || !["private", "public"].includes(exposure)) {
      throw new Error("Usage: arcten services ports add <service-id> --container-port <1-65535> [--host-port <1024-65535>] [--protocol tcp|udp] [--exposure private|public] [--label text]");
    }
    const containerPort = Number(containerRaw);
    const hostPort = hostRaw ? Number(hostRaw) : undefined;
    if (containerPort < 1 || containerPort > 65535 || (hostPort != null && (hostPort < 1024 || hostPort > 65535))) throw new Error("Port number is out of range.");
    const result = await api<{ id: string; hostPort: number; deploymentId: string | null }>(endpoint, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ containerPort, ...(hostPort ? { hostPort } : {}), protocol, exposure, label: flag("label") ?? "" }),
    });
    console.log(`${protocol.toUpperCase()} host port ${result.hostPort} allocated (${exposure})${result.deploymentId ? `; config deployment ${result.deploymentId} queued` : "; included in the first deployment"}.`);
    return 0;
  }
  if (subcommand === "database-bindings") {
    const action = argv[2];
    const serviceId = argv[3];
    if (!serviceId || !["list", "set", "remove"].includes(action ?? "")) {
      throw new Error("Usage: arcten services database-bindings <list|set|remove> <service-id> [env-key] [database-id] [--org <slug|id>]");
    }
    const org = await selectedOrganization();
    const endpoint = `/organizations/${org.id}/services/${encodeURIComponent(serviceId)}/database-bindings`;
    if (action === "list") {
      const result = await api<{ items: {
        envKey: string; databaseId: string | null; databaseName: string | null; engine: string | null;
        enabled: boolean; needsRedeploy: boolean; redeployFailed: boolean;
      }[] }>(endpoint);
      console.log(`Managed database bindings · ${serviceId}`);
      for (const binding of result.items) {
        const state = !binding.enabled ? "disabled" : binding.redeployFailed ? "redeploy failed" : binding.needsRedeploy ? "redeploy pending" : "ready";
        console.log(`${binding.envKey}\t${binding.databaseName ?? "unbound"}\t${binding.engine ?? ""}\t${state}\t${binding.databaseId ?? ""}`);
      }
      if (!result.items.length) console.log("No managed database bindings.");
      return 0;
    }
    const envKey = argv[4];
    if (!envKey || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(envKey)) throw new Error("Provide a valid environment key (letters, digits, and underscores; cannot start with a digit).");
    const bindingEndpoint = `${endpoint}/${encodeURIComponent(envKey)}`;
    if (action === "remove") {
      await api(bindingEndpoint, { method: "DELETE" });
      console.log(`Database binding ${envKey} disabled; the service runtime will be updated.`);
      return 0;
    }
    const databaseId = argv[5];
    if (!databaseId) throw new Error("Usage: arcten services database-bindings set <service-id> <env-key> <database-id> [--org <slug|id>]");
    const result = await api<{ databaseName: string; engine: string; needsRedeploy: boolean }>(bindingEndpoint, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ databaseId }),
    });
    console.log(`Database ${result.databaseName} (${result.engine}) bound to ${envKey}${result.needsRedeploy ? "; runtime update pending" : ""}.`);
    return 0;
  }
  if (subcommand === "volume") {
    const action = argv[2];
    const serviceId = argv[3];
    if (!serviceId || !["backups", "backup", "backup-schedule", "protect-backup", "release-backup", "delete-backup", "recover-from-backup"].includes(action ?? "")) {
      throw new Error("Usage: arcten services volume <backups|backup|backup-schedule|protect-backup|release-backup|delete-backup|recover-from-backup> <service-id> [backup-id] [fields]");
    }
    const org = await selectedOrganization();
    const endpoint = `/organizations/${org.id}/services/${encodeURIComponent(serviceId)}/volume`;
    if (action === "backups") {
      const result = await api<{ items: { id: string; source: string; status: string; sizeBytes: number | null; sha256: string | null; protectedAt: string | null; error: string | null; createdAt: string; finishedAt: string | null }[]; restores: { id: string; targetServiceId: string; targetServiceName: string; status: string; error: string | null; createdAt: string; finishedAt: string | null }[] }>(`${endpoint}/backups`);
      console.log(`Persistent volume backups · ${serviceId}`);
      for (const backup of result.items) console.log(`${backup.createdAt}\t${backup.source}\t${backup.status}${backup.protectedAt ? "\tprotected" : ""}${backup.sizeBytes == null ? "" : `\t${backup.sizeBytes} bytes`}${backup.sha256 ? `\tsha256 ${backup.sha256}` : ""}${backup.error ? `\t${backup.error}` : ""}\t${backup.id}`);
      for (const restore of result.restores) console.log(`Recovery ${restore.createdAt}\t${restore.status}\t→ ${restore.targetServiceName} (${restore.targetServiceId})${restore.error ? `\t${restore.error}` : ""}\t${restore.id}`);
      if (!result.items.length && !result.restores.length) console.log("No persistent volume backups or recoveries.");
      return 0;
    }
    if (action === "backup") {
      const result = await api<{ backup: { id: string; status: string } }>(`${endpoint}/backups`, { method: "POST" });
      console.log(`Persistent service-volume backup queued (${result.backup.status}, ${result.backup.id}). The service must be stopped and off-node backup storage configured.`);
      return 0;
    }
    if (action === "backup-schedule") {
      const enabled = argv.includes("--enabled"), disabled = argv.includes("--disabled");
      if (enabled === disabled) throw new Error("Choose exactly one of --enabled or --disabled.");
      const interval = flag("interval"), retentionRaw = flag("retention");
      if (!(interval === "daily" || interval === "weekly")) throw new Error("Choose --interval daily or --interval weekly.");
      if (!retentionRaw || !/^\d+$/.test(retentionRaw) || Number(retentionRaw) < 1 || Number(retentionRaw) > 100) throw new Error("--retention must be a whole number from 1 to 100.");
      const result = await api<{ enabled: boolean; intervalHours: number; retentionCount: number; nextRunAt: string | null; lastError: string | null }>(`${endpoint}/backup-schedule`, {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled, intervalHours: interval === "weekly" ? 168 : 24, retentionCount: Number(retentionRaw) }),
      });
      console.log(`Automatic persistent-volume backups ${result.enabled ? "enabled" : "paused"} (${result.intervalHours === 168 ? "weekly" : "daily"}, keep ${result.retentionCount})${result.nextRunAt ? `; next eligible backup ${result.nextRunAt}` : ""}. Backups wait until the service is stopped.`);
      if (result.lastError) console.log(`Latest schedule status: ${result.lastError}`);
      return 0;
    }
    const backupId = argv[4];
    if (!backupId) throw new Error(`Usage: arcten services volume ${action} <service-id> <backup-id> [--confirm --target-stopped-and-empty]`);
    if (action === "protect-backup" || action === "release-backup") {
      const result = await api<{ protectedAt: string | null }>(`${endpoint}/backups/${encodeURIComponent(backupId)}/protection`, {
        method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ protected: action === "protect-backup" }),
      });
      console.log(result.protectedAt ? `Recovery point ${backupId} is protected from automatic retention.` : `Recovery point ${backupId} is released from retention protection.`);
      return 0;
    }
    if (action === "delete-backup") {
      if (!argv.includes("--confirm")) throw new Error("Deleting a persistent volume backup removes its off-node recovery copy. Pass --confirm.");
      await api(`${endpoint}/backups/${encodeURIComponent(backupId)}`, { method: "DELETE" });
      console.log(`Persistent service-volume backup ${backupId} deletion queued.`);
      return 0;
    }
    if (!argv.includes("--confirm") || !argv.includes("--target-stopped-and-empty")) {
      throw new Error("Usage: arcten services volume recover-from-backup <target-service-id> <source-backup-id> --confirm --target-stopped-and-empty (target must be stopped with an empty volume on another node)");
    }
    const result = await api<{ restoreId: string }>(`${endpoint}/restore`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ backupId, confirm: true }),
    });
    console.log(`Cross-node persistent volume recovery queued (${result.restoreId}). The target must remain stopped while Arcten verifies and extracts the backup.`);
    return 0;
  }
  if (subcommand === "schedule") {
    const action = argv[2];
    const serviceId = argv[3];
    if (!action || !["list", "create", "update", "delete", "run", "usage", "backup-schedule", "backup", "restore", "protect-backup", "release-backup", "delete-backup", "recover-from-backup"].includes(action) || !serviceId) {
      throw new Error("Usage: arcten services schedule <list|create|update|delete|run|usage|backup-schedule|backup|restore|protect-backup|release-backup|delete-backup|recover-from-backup> <service-id> [schedule-id] [fields]");
    }
    const org = await selectedOrganization();
    const endpoint = `/organizations/${org.id}/services/${encodeURIComponent(serviceId)}/scheduled-jobs`;
    if (action === "list") {
      const result = await api<{ items: {
        id: string; name: string; cron: string; timeZone: string; command: string; enabled: boolean; runRequestedAt: string | null; activeRuns: number; maxConcurrentRuns: number;
        persistentMountPath: string | null; persistentDataLimitBytes: number | null; persistentDataLimitInodes: number | null;
        nextRunAt: string; backupSchedule: { enabled: boolean; intervalHours: number; retentionCount: number; nextRunAt: string | null; lastError: string | null } | null;
        backups: { id: string; status: string; sizeBytes: number | null; protectedAt: string | null; error: string | null; createdAt: string; finishedAt: string | null }[];
        runs: { status: string; startedAt: string; finishedAt: string | null; error: string | null; logs: { at: string; stream: string; line: string }[] }[];
      }[] }>(endpoint);
      console.log(`Scheduled commands · ${serviceId}`);
      for (const schedule of result.items) {
        console.log(`${schedule.name}\t${schedule.enabled ? "enabled" : "disabled"}${schedule.runRequestedAt ? " · manual run queued" : ""}\truns ${schedule.activeRuns}/${schedule.maxConcurrentRuns}\t${schedule.cron}\t${schedule.timeZone}\tnext ${schedule.nextRunAt}\t${schedule.id}`);
        console.log(`  command: ${schedule.command}`);
        if (schedule.persistentMountPath) console.log(`  persistent data: ${schedule.persistentMountPath}${schedule.persistentDataLimitBytes == null || schedule.persistentDataLimitInodes == null ? " · uncapped" : ` · ${schedule.persistentDataLimitBytes} bytes / ${schedule.persistentDataLimitInodes} inodes`}`);
        if (schedule.backupSchedule) console.log(`  data backups: ${schedule.backupSchedule.enabled ? `automatic ${schedule.backupSchedule.intervalHours === 168 ? "weekly" : "daily"}` : "automatic paused"} · keep ${schedule.backupSchedule.retentionCount}${schedule.backupSchedule.nextRunAt ? ` · next ${schedule.backupSchedule.nextRunAt}` : ""}${schedule.backupSchedule.lastError ? ` · error: ${schedule.backupSchedule.lastError}` : ""}`);
        for (const backup of schedule.backups) console.log(`  backup ${backup.createdAt}\t${backup.status}${backup.sizeBytes == null ? "" : `\t${backup.sizeBytes} bytes`}${backup.protectedAt ? "\tprotected" : ""}${backup.error ? `\t${backup.error}` : ""}\t${backup.id}`);
        for (const run of schedule.runs) {
          console.log(`  run ${run.startedAt}\t${run.status}${run.finishedAt ? `\tfinished ${run.finishedAt}` : ""}${run.error ? `\t${run.error}` : ""}`);
          for (const line of run.logs) console.log(`    ${line.at}\t${line.stream}\t${line.line}`);
        }
      }
      if (!result.items.length) console.log("No scheduled commands.");
      return 0;
    }
    if (action === "create") {
      const name = flag("name"), cron = flag("cron"), command = flag("command");
      if (!name || !cron || !command) throw new Error("Usage: arcten services schedule create <service-id> --name <name> --cron '<five-field cron>' --command '<command>' [--timezone <IANA zone>] [--timeout 10-3600] [--max-concurrent 1-10] [--mount <container path>] [--data-limit-gib 0.0625-1024 --inode-limit 1000-10000000 | --unlimited-data] [--disabled]");
      const timeoutRaw = flag("timeout") ?? "600";
      if (!/^\d+$/.test(timeoutRaw)) throw new Error("--timeout must be a whole number from 10 to 3600 seconds.");
      const concurrentRaw = flag("max-concurrent") ?? "1";
      if (!/^\d+$/.test(concurrentRaw) || Number(concurrentRaw) < 1 || Number(concurrentRaw) > 10) throw new Error("--max-concurrent must be a whole number from 1 to 10.");
      if (flag("mount") && Number(concurrentRaw) > 1) throw new Error("Persistent data schedules require --max-concurrent 1.");
      if (argv.includes("--unlimited-data") && (flag("data-limit-gib") !== undefined || flag("inode-limit") !== undefined)) throw new Error("Choose --unlimited-data or explicit data limits.");
      if (argv.includes("--unlimited-data") && !flag("mount")) throw new Error("--unlimited-data requires --mount.");
      if ((flag("data-limit-gib") !== undefined || flag("inode-limit") !== undefined) && !flag("mount")) throw new Error("--data-limit-gib and --inode-limit require --mount.");
      const quotaBytes = flag("data-limit-gib") === undefined ? undefined : parseGiBFlag(flag("data-limit-gib")!, "--data-limit-gib");
      const inodeLimit = flag("inode-limit") === undefined ? undefined : parseInodeLimit(flag("inode-limit")!);
      if ((quotaBytes === undefined) !== (inodeLimit === undefined)) throw new Error("Configure both --data-limit-gib and --inode-limit, or use --unlimited-data.");
      const result = await api<{ id: string; nextRunAt: string }>(endpoint, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ name, cron, command, timeZone: flag("timezone") ?? "UTC", timeoutSeconds: Number(timeoutRaw), maxConcurrentRuns: Number(concurrentRaw), persistentMountPath: flag("mount") ?? null,
          ...(argv.includes("--unlimited-data") ? { persistentDataLimitBytes: null, persistentDataLimitInodes: null } : quotaBytes !== undefined ? { persistentDataLimitBytes: quotaBytes, persistentDataLimitInodes: inodeLimit } : {}), enabled: !argv.includes("--disabled") }),
      });
      console.log(`Scheduled command ${name} created (${result.id}); next run ${result.nextRunAt}.`);
      return 0;
    }
    const scheduleId = argv[4];
    if (!scheduleId) throw new Error(`Usage: arcten services schedule ${action} <service-id> <schedule-id> [fields]`);
    const scheduleEndpoint = `${endpoint}/${encodeURIComponent(scheduleId)}`;
    if (action === "usage") {
      const usage = await api<{ initialized: boolean; allocatedBytes: number; inodeCount: number; sampledAt: string }>(`${scheduleEndpoint}/data-usage`);
      console.log(usage.initialized
        ? `Scheduled data usage · ${scheduleId}\n${usage.allocatedBytes} allocated bytes · ${usage.inodeCount} inodes · sampled ${usage.sampledAt}`
        : `Scheduled data directory hasn't been created yet · sampled ${usage.sampledAt}.`);
      return 0;
    }
    if (action === "backup-schedule") {
      const enabled = argv.includes("--enabled"), disabled = argv.includes("--disabled");
      if (enabled === disabled) throw new Error("Choose exactly one of --enabled or --disabled.");
      const interval = flag("interval"), retentionRaw = flag("retention");
      if (!(interval === "daily" || interval === "weekly")) throw new Error("Choose --interval daily or --interval weekly.");
      if (!retentionRaw || !/^\d+$/.test(retentionRaw) || Number(retentionRaw) < 1 || Number(retentionRaw) > 100) throw new Error("--retention must be a whole number from 1 to 100.");
      const result = await api<{ enabled: boolean; intervalHours: number; retentionCount: number; nextRunAt: string | null }>(`${scheduleEndpoint}/backup-schedule`, {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled, intervalHours: interval === "weekly" ? 168 : 24, retentionCount: Number(retentionRaw) }),
      });
      console.log(`Automatic workload backups ${result.enabled ? "enabled" : "paused"} (${result.intervalHours === 168 ? "weekly" : "daily"}, keep ${result.retentionCount})${result.nextRunAt ? `; next ${result.nextRunAt}` : ""}.`);
      return 0;
    }
    if (action === "backup") {
      const result = await api<{ backup: { id: string; status: string } }>(`${scheduleEndpoint}/backups`, { method: "POST" });
      console.log(`Scheduled workload data backup queued (${result.backup.status}, ${result.backup.id}). The job must be paused and idle.`);
      return 0;
    }
    if (action === "restore") {
      const backupId = argv[5];
      if (!backupId || !argv.includes("--confirm")) throw new Error("Usage: arcten services schedule restore <service-id> <schedule-id> <backup-id> --confirm");
      const result = await api<{ restoreId: string }>(`${scheduleEndpoint}/backups/${encodeURIComponent(backupId)}/restore`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirm: true }),
      });
      console.log(`Scheduled workload restore queued (${result.restoreId}). Keep the job paused and inspect its data before resuming.`);
      return 0;
    }
    if (action === "protect-backup" || action === "release-backup") {
      const backupId = argv[5];
      if (!backupId) throw new Error(`Usage: arcten services schedule ${action} <service-id> <schedule-id> <backup-id>`);
      const result = await api<{ protectedAt: string | null }>(`${scheduleEndpoint}/backups/${encodeURIComponent(backupId)}/protection`, {
        method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ protected: action === "protect-backup" }),
      });
      console.log(result.protectedAt ? `Recovery point ${backupId} is protected from automatic retention.` : `Recovery point ${backupId} is released from retention protection.`);
      return 0;
    }
    if (action === "delete-backup") {
      const backupId = argv[5];
      if (!backupId || !argv.includes("--confirm")) throw new Error("Usage: arcten services schedule delete-backup <service-id> <schedule-id> <backup-id> --confirm");
      await api(`${scheduleEndpoint}/backups/${encodeURIComponent(backupId)}`, { method: "DELETE" });
      console.log(`Off-node scheduled workload backup ${backupId} deletion queued.`);
      return 0;
    }
    if (action === "recover-from-backup") {
      const backupId = argv[5];
      if (!backupId || !argv.includes("--confirm") || !argv.includes("--source-quiesced")) {
        throw new Error("Usage: arcten services schedule recover-from-backup <target-service-id> <target-schedule-id> <source-backup-id> --confirm --source-quiesced");
      }
      const result = await api<{ restoreId: string }>(`${scheduleEndpoint}/restore-from-backup`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ sourceBackupId: backupId, confirm: true, sourceQuiesced: true }),
      });
      console.log(`Cross-node scheduled workload recovery queued (${result.restoreId}). Keep the target paused and check its data before resuming.`);
      return 0;
    }
    if (action === "run") {
      const result = await api<{ requestedAt: string }>(`${scheduleEndpoint}/run`, { method: "POST" });
      console.log(`Scheduled command ${scheduleId} queued for an immediate run (${result.requestedAt}).`);
      return 0;
    }
    if (action === "delete") {
      if (!argv.includes("--confirm")) throw new Error("Deleting a schedule removes its run history. Pass --confirm; persistent volume data is retained on its node.");
      await api(scheduleEndpoint, { method: "DELETE" });
      console.log(`Scheduled command ${scheduleId} deleted; its persistent volume data was retained.`);
      return 0;
    }
    const patch: Record<string, unknown> = {};
    for (const key of ["name", "cron", "command"] as const) if (flag(key) !== undefined) patch[key] = flag(key);
    if (flag("timezone") !== undefined) patch.timeZone = flag("timezone");
    if (flag("timeout") !== undefined) {
      const timeoutRaw = flag("timeout")!;
      if (!/^\d+$/.test(timeoutRaw)) throw new Error("--timeout must be a whole number from 10 to 3600 seconds.");
      patch.timeoutSeconds = Number(timeoutRaw);
    }
    if (flag("mount") !== undefined) patch.persistentMountPath = flag("mount");
    if (argv.includes("--clear-mount")) {
      if (flag("data-limit-gib") !== undefined || flag("inode-limit") !== undefined) throw new Error("--clear-mount cannot be combined with explicit data limits.");
      patch.persistentMountPath = null;
      patch.persistentDataLimitBytes = null;
      patch.persistentDataLimitInodes = null;
    }
    if (argv.includes("--unlimited-data") && (flag("data-limit-gib") !== undefined || flag("inode-limit") !== undefined)) throw new Error("Choose --unlimited-data or explicit data limits.");
    if ((flag("data-limit-gib") !== undefined) !== (flag("inode-limit") !== undefined)) throw new Error("Configure both --data-limit-gib and --inode-limit.");
    if (argv.includes("--unlimited-data")) { patch.persistentDataLimitBytes = null; patch.persistentDataLimitInodes = null; }
    else if (flag("data-limit-gib") !== undefined && flag("inode-limit") !== undefined) {
      patch.persistentDataLimitBytes = parseGiBFlag(flag("data-limit-gib")!, "--data-limit-gib");
      patch.persistentDataLimitInodes = parseInodeLimit(flag("inode-limit")!);
    }
    if (flag("max-concurrent") !== undefined) {
      const concurrentRaw = flag("max-concurrent")!;
      if (!/^\d+$/.test(concurrentRaw) || Number(concurrentRaw) < 1 || Number(concurrentRaw) > 10) throw new Error("--max-concurrent must be a whole number from 1 to 10.");
      patch.maxConcurrentRuns = Number(concurrentRaw);
    }
    if (argv.includes("--enabled") && argv.includes("--disabled")) throw new Error("Choose either --enabled or --disabled.");
    if (argv.includes("--enabled")) patch.enabled = true;
    if (argv.includes("--disabled")) patch.enabled = false;
    if (!Object.keys(patch).length) throw new Error("Provide at least one field to update.");
    const result = await api<{ name: string; nextRunAt: string }>(scheduleEndpoint, {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(patch),
    });
    console.log(`Scheduled command ${result.name} updated; next run ${result.nextRunAt}.`);
    return 0;
  }
  if (subcommand && ["deploy", "start", "stop", "restart", "logs", "revisions", "rollback"].includes(subcommand)) {
    const serviceId = argv[2];
    if (!serviceId) throw new Error(`Usage: arcten services ${subcommand} <service-id>${subcommand === "rollback" ? " <revision-number>" : ""} [--org <slug|id>]`);
    const org = await selectedOrganization();
    const path = `/organizations/${org.id}/services/${encodeURIComponent(serviceId)}`;
    if (subcommand === "deploy") {
      const result = await api<{ id: string; number: number; status: string }>(`${path}/deployments`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      console.log(`Deployment ${result.number} queued (${result.id}, ${result.status}).`);
    } else if (["start", "stop", "restart"].includes(subcommand)) {
      const result = await api<{ operationId: string }>(`${path}/actions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: subcommand }) });
      console.log(`${subcommand[0]!.toUpperCase()}${subcommand.slice(1)} queued (${result.operationId}).`);
    } else if (subcommand === "logs") {
      const tail = flag("tail") ?? "200";
      if (!/^\d+$/.test(tail) || Number(tail) < 1 || Number(tail) > 2000) throw new Error("--tail must be a number from 1 to 2000.");
      const result = await api<{ container: string | null; lines: { at: string; stream: string; text: string }[] }>(`${path}/logs?tail=${encodeURIComponent(tail)}`);
      for (const line of result.lines) console.log(`${line.at}\t${line.stream}\t${line.text}`);
      if (!result.lines.length) console.log(result.container ? `No recent logs from ${result.container}.` : "No running container.");
    } else if (subcommand === "revisions") {
      const result = await api<{ items: { id: string; number: number; imageDigest: string; commitSha: string | null; commitMessage: string | null; current: boolean }[] }>(`${path}/revisions`);
      console.log(`Revisions · ${serviceId}`);
      for (const revision of result.items) console.log([revision.number, revision.current ? "current" : "", revision.imageDigest, revision.commitSha ?? "", revision.commitMessage ?? ""].join("\t"));
      if (!result.items.length) console.log("No revisions.");
    } else {
      const revisionNumber = argv[3];
      if (!revisionNumber || !/^\d+$/.test(revisionNumber)) throw new Error("Usage: arcten services rollback <service-id> <revision-number> [--org <slug|id>]");
      const revisions = await api<{ items: { id: string; number: number }[] }>(`${path}/revisions`);
      const revision = revisions.items.find((item) => item.number === Number(revisionNumber));
      if (!revision) throw new Error(`Revision ${revisionNumber} was not found for service ${serviceId}.`);
      const deployment = await api<{ id: string; number: number; status: string }>(`${path}/deployments`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ revisionId: revision.id }) });
      console.log(`Rollback to revision ${revisionNumber} queued as deployment ${deployment.number} (${deployment.id}, ${deployment.status}).`);
    }
    return 0;
  }
  if (subcommand !== "list") throw new Error("Usage: arcten services <list|deploy|start|stop|restart|logs|revisions|rollback|domains|schedule|database-bindings|sftp> …");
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
  const subcommand = argv[1];
  if (["backups", "backup-schedule", "backup", "restore-backup", "recover-from-backup", "protect-backup", "release-backup", "delete-backup"].includes(subcommand ?? "")) {
    const databaseId = argv[2];
    if (!databaseId) throw new Error(`Usage: arcten databases ${subcommand} <database-id> [fields] [--org <slug|id>]`);
    const org = await selectedOrganization();
    const endpoint = `/organizations/${org.id}/databases/${encodeURIComponent(databaseId)}`;
    if (subcommand === "backups") {
      const result = await api<{ items: { id: string; status: string; sizeBytes: number | null; offsite: boolean; protectedAt: string | null; error: string | null; createdAt: string; finishedAt: string | null }[];
        schedule: { enabled: boolean; intervalHours: number; retentionCount: number; nextRunAt: string | null } | null;
        lastRestore: { status: string; error: string | null; createdAt: string; finishedAt: string | null } | null }>(`${endpoint}/backups`);
      console.log(`Database backups · ${databaseId}`);
      if (result.schedule) console.log(`Automatic backups ${result.schedule.enabled ? `enabled (${result.schedule.intervalHours === 168 ? "weekly" : "daily"})` : "paused"} · keep ${result.schedule.retentionCount}${result.schedule.nextRunAt ? ` · next ${result.schedule.nextRunAt}` : ""}`);
      for (const item of result.items) console.log(`${item.createdAt}\t${item.status}${item.offsite ? "\toff-node" : "\tlocal"}${item.sizeBytes == null ? "" : `\t${item.sizeBytes} bytes`}${item.protectedAt ? "\tprotected" : ""}${item.error ? `\t${item.error}` : ""}\t${item.id}`);
      if (!result.items.length) console.log("No database backups.");
      if (result.lastRestore) console.log(`Latest restore ${result.lastRestore.createdAt}\t${result.lastRestore.status}${result.lastRestore.error ? `\t${result.lastRestore.error}` : ""}`);
      return 0;
    }
    if (subcommand === "backup-schedule") {
      const enabled = argv.includes("--enabled"), disabled = argv.includes("--disabled");
      if (enabled === disabled) throw new Error("Choose exactly one of --enabled or --disabled.");
      const interval = flag("interval"), retentionRaw = flag("retention");
      if (!(interval === "daily" || interval === "weekly")) throw new Error("Choose --interval daily or --interval weekly.");
      if (!retentionRaw || !/^\d+$/.test(retentionRaw) || Number(retentionRaw) < 1 || Number(retentionRaw) > 100) throw new Error("--retention must be a whole number from 1 to 100.");
      const result = await api<{ enabled: boolean; intervalHours: number; retentionCount: number; nextRunAt: string | null }>(`${endpoint}/backup-schedule`, {
        method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled, intervalHours: interval === "weekly" ? 168 : 24, retentionCount: Number(retentionRaw) }),
      });
      console.log(`Automatic database backups ${result.enabled ? "enabled" : "paused"} (${result.intervalHours === 168 ? "weekly" : "daily"}, keep ${result.retentionCount})${result.nextRunAt ? `; next ${result.nextRunAt}` : ""}.`);
      return 0;
    }
    if (subcommand === "backup") {
      const result = await api<{ id: string; status: string }>(`${endpoint}/backups`, { method: "POST" });
      console.log(`Database backup queued (${result.status}, ${result.id}).`);
      return 0;
    }
    if (subcommand === "restore-backup") {
      const backupId = argv[3];
      if (!backupId || !argv.includes("--confirm") || !argv.includes("--target-consumers-stopped")) throw new Error("Usage: arcten databases restore-backup <database-id> <backup-id> --confirm --target-consumers-stopped");
      const result = await api<{ restoreId: string }>(`${endpoint}/backups/${encodeURIComponent(backupId)}/restore`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirm: true, targetConsumersStopped: true }),
      });
      console.log(`Database restore queued (${result.restoreId}). Keep all applications using the target database stopped until recovery is verified.`);
      return 0;
    }
    if (subcommand === "protect-backup" || subcommand === "release-backup") {
      const backupId = argv[3];
      if (!backupId) throw new Error(`Usage: arcten databases ${subcommand} <database-id> <backup-id>`);
      const result = await api<{ protectedAt: string | null }>(`${endpoint}/backups/${encodeURIComponent(backupId)}/protection`, {
        method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ protected: subcommand === "protect-backup" }),
      });
      console.log(result.protectedAt ? `Recovery point ${backupId} is protected from automatic retention.` : `Recovery point ${backupId} is released from retention protection.`);
      return 0;
    }
    if (subcommand === "recover-from-backup") {
      const backupId = argv[3];
      if (!backupId || !argv.includes("--confirm") || !argv.includes("--target-consumers-stopped") || !argv.includes("--source-fenced")) {
        throw new Error("Usage: arcten databases recover-from-backup <target-database-id> <source-backup-id> --confirm --target-consumers-stopped --source-fenced");
      }
      const result = await api<{ restoreId: string }>(`${endpoint}/restore-from-backup`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceBackupId: backupId, confirm: true, targetConsumersStopped: true, sourceFenced: true }),
      });
      console.log(`Cross-node database recovery queued (${result.restoreId}). Keep consumers stopped and keep the old source fenced until recovery is verified.`);
      return 0;
    }
    if (subcommand === "delete-backup") {
      const backupId = argv[3];
      if (!backupId || !argv.includes("--confirm")) throw new Error("Usage: arcten databases delete-backup <database-id> <backup-id> --confirm");
      await api(`${endpoint}/backups/${encodeURIComponent(backupId)}`, { method: "DELETE" });
      console.log(`Database backup ${backupId} deletion queued.`);
      return 0;
    }
  }
  if (["replication", "auto-failover", "promote-replica", "replicate", "discard-replica"].includes(subcommand ?? "")) {
    const databaseId = argv[2];
    if (!databaseId) throw new Error(`Usage: arcten databases ${subcommand} <database-id> [--org <slug|id>]`);
    const org = await selectedOrganization();
    const endpoint = `/organizations/${org.id}/databases/${encodeURIComponent(databaseId)}/replicas`;
    if (subcommand === "auto-failover") {
      const value = argv[3];
      if (value !== "on" && value !== "off") throw new Error("Usage: arcten databases auto-failover <database-id> <on|off> [--accept-possible-data-loss]");
      if (value === "on" && !argv.includes("--accept-possible-data-loss")) throw new Error("Enabling asynchronous failover requires --accept-possible-data-loss because transactions not received by the standby may be lost.");
      const result = await api<{ enabled: boolean; state: string }>(endpoint + "/auto-failover", {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: value === "on", ...(value === "on" ? { confirmPossibleDataLoss: true } : {}) }),
      });
      console.log(`Automatic PostgreSQL failover ${result.enabled ? `armed (${result.state})` : "disabled"}.`);
      return 0;
    }
    if (subcommand === "replication") {
      const { replica } = await api<{ replica: { status: string; primaryNodeName: string; primaryRetirementState: string; primaryRetirementPending: boolean; replicaNodeName: string; address: string | null; port: number; lagBytes: number | null; lastError: string | null; updatedAt: string; autoFailoverEnabled: boolean; autoFailoverState: string; autoFailoverError: string | null } | null }>(endpoint);
      if (!replica) { console.log(`No PostgreSQL standby is configured for ${databaseId}.`); return 0; }
      const lag = replica.lagBytes == null ? "unknown" : `${replica.lagBytes} bytes`;
      console.log(`PostgreSQL replication · ${databaseId}`);
      console.log(`Status       ${replica.status}`);
      console.log(`Auto-failover ${replica.autoFailoverEnabled ? `armed (${replica.autoFailoverState})` : replica.autoFailoverState}`);
      if (replica.autoFailoverError) console.log(`Failover note ${replica.autoFailoverError}`);
      console.log(`Primary      ${replica.primaryNodeName}`);
      if (replica.status === "promoted") console.log(`Old primary  ${replica.primaryRetirementPending ? "stop in progress" : replica.primaryRetirementState}${replica.primaryRetirementState === "stopped" ? " (confirmed)" : " — keep external fence active"}`);
      console.log(`Standby      ${replica.replicaNodeName}`);
      console.log(`Lag          ${lag}`);
      console.log(`Endpoint     ${replica.address ? `${replica.address}:${replica.port}` : "not available"}`);
      console.log(`Updated      ${replica.updatedAt}`);
      if (replica.lastError) console.log(`Last error   ${replica.lastError}`);
      return 0;
    }
    if (subcommand === "replicate") {
      const targetNodeId = argv[3];
      if (!targetNodeId) throw new Error("Usage: arcten databases replicate <database-id> <target-node-id> [--org <slug|id>]");
      const result = await api<{ replicationId: string; operationId: string; status: string }>(endpoint, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ targetNodeId }),
      });
      console.log(`PostgreSQL standby preparation queued (${result.status}, operation ${result.operationId}, replication ${result.replicationId}).`);
      return 0;
    }
    if (subcommand === "discard-replica") {
      if (!argv.includes("--confirm")) throw new Error("Discarding a failed standby requires --confirm. This removes the standby container and its data volume, while leaving the primary database intact.");
      await api(endpoint + "/discard", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirm: true }) });
      console.log(`Failed PostgreSQL standby discarded for ${databaseId}; primary data was left in place.`);
      return 0;
    }
    if (!argv.includes("--confirm-source-fenced") || !argv.includes("--accept-possible-data-loss")) {
      throw new Error("Promotion requires --confirm-source-fenced and --accept-possible-data-loss. Fence the old primary externally if its node is unreachable; asynchronous replication may have lost recent writes.");
    }
    const result = await api<{ replicationId: string; operationId: string; status: string }>(`${endpoint}/promote`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ sourceFenced: true, acceptPossibleDataLoss: true }),
    });
    console.log(`PostgreSQL standby promotion queued (${result.status}, operation ${result.operationId}, replication ${result.replicationId}).`);
    return 0;
  }
  if (["start", "stop", "restart"].includes(subcommand ?? "")) {
    const databaseId = argv[2];
    if (!databaseId) throw new Error(`Usage: arcten databases ${subcommand} <database-id> [--org <slug|id>]`);
    const org = await selectedOrganization();
    const result = await api<{ operationId: string }>(`/organizations/${org.id}/databases/${encodeURIComponent(databaseId)}/actions/${subcommand}`, { method: "POST" });
    console.log(`Database ${subcommand} queued (${result.operationId}).`);
    return 0;
  }
  if (subcommand !== "list") throw new Error("Usage: arcten databases <list|start|stop|restart|replication|auto-failover|replicate|promote-replica|discard-replica> …");
  const org = await selectedOrganization();
  const result = await api<{ items: { id: string; name: string; engineName: string; version: string; status: string; node: { name: string } | null; address: string | null }[] }>("/organizations/" + org.id + "/databases");
  console.log("Databases · " + org.name);
  for (const item of result.items) console.log([item.name, item.engineName, item.version, item.status, item.node?.name ?? "unplaced", item.address ?? "", item.id].join("\t"));
  if (!result.items.length) console.log("No databases.");
  return 0;
}

async function minecraft() {
  if (argv[1] === "firewall") {
    const serverId = argv[2], action = argv[3];
    if (!serverId || !["status", "enable", "disable"].includes(action ?? "")) {
      throw new Error("Usage: arcten minecraft firewall <server-id> <status|enable|disable> [--confirm-spectrum-configured|--confirm-direct-exposure] [--org <slug|id>]");
    }
    const org = await selectedOrganization();
    const endpoint = `/organizations/${encodeURIComponent(org.id)}/minecraft/servers/${encodeURIComponent(serverId)}/cloudflare-firewall`;
    if (action === "status") {
      const result = await api<{ state: string; enabled: boolean; port: number | null; protocol: "tcp" | "udp"; rangesFetchedAt: string | null }>(endpoint);
      console.log(`Cloudflare Spectrum origin policy · ${serverId}`);
      console.log(`State\t${result.state}`);
      console.log(`Origin\t${result.port == null ? "unplaced" : `${result.port}/${result.protocol}`}`);
      console.log(`Ranges refreshed\t${result.rangesFetchedAt ?? "not configured"}`);
      return 0;
    }
    const enable = action === "enable";
    if (enable && !argv.includes("--confirm-spectrum-configured")) throw new Error("Before enabling, configure the Cloudflare Spectrum application to this origin and pass --confirm-spectrum-configured.");
    if (!enable && !argv.includes("--confirm-direct-exposure")) throw new Error("Disabling permits direct-origin traffic; pass --confirm-direct-exposure to continue.");
    const result = await api<{ enabled: boolean; port: number; rangesFetchedAt: string | null }>(endpoint, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(enable ? { enabled: true, confirmSpectrumConfigured: true } : { enabled: false, confirmDirectExposure: true }),
    });
    console.log(`Cloudflare Spectrum origin filtering ${result.enabled ? "enabled" : "disabled"} for ${result.port}.`);
    if (result.rangesFetchedAt) console.log(`Cloudflare IPv4 ranges sampled ${result.rangesFetchedAt}.`);
    return 0;
  }
  if (["backups", "backup", "backup-schedule", "restore-backup", "recover-from-backup", "delete-backup"].includes(argv[1] ?? "")) {
    const action = argv[1]!;
    const serverId = argv[2];
    if (!serverId) throw new Error(`Usage: arcten minecraft ${action} <server-id> [fields] [--org <slug|id>]`);
    const org = await selectedOrganization();
    const endpoint = `/organizations/${org.id}/minecraft/servers/${encodeURIComponent(serverId)}`;
    if (action === "backups") {
      const result = await api<{ items: { id: string; kind: string; status: string; note: string | null; sizeBytes: number | null; sha256: string | null; offsite: boolean; protectedAt: string | null; error: string | null; createdAt: string; finishedAt: string | null; restoring: boolean }[];
        schedule: { enabled: boolean; intervalHours: number; retentionCount: number; nextRunAt: string | null } | null;
        lastRestore: { status: string; error: string | null; createdAt: string; finishedAt: string | null } | null }>(`${endpoint}/backups`);
      console.log(`Minecraft backups · ${serverId}`);
      if (result.schedule) console.log(`Automatic backups ${result.schedule.enabled ? `enabled (${result.schedule.intervalHours === 168 ? "weekly" : "daily"})` : "paused"} · keep ${result.schedule.retentionCount}${result.schedule.nextRunAt ? ` · next ${result.schedule.nextRunAt}` : ""}`);
      for (const item of result.items) console.log(`${item.createdAt}\t${item.kind}\t${item.status}${item.offsite ? "\tnode + off-node" : "\tlocal only"}${item.sizeBytes == null ? "" : `\t${item.sizeBytes} bytes`}${item.protectedAt ? "\tprotected" : ""}${item.restoring ? "\trestoring" : ""}${item.error ? `\t${item.error}` : ""}\t${item.id}`);
      if (!result.items.length) console.log("No Minecraft backups.");
      if (result.lastRestore) console.log(`Latest restore ${result.lastRestore.createdAt}\t${result.lastRestore.status}${result.lastRestore.error ? `\t${result.lastRestore.error}` : ""}`);
      return 0;
    }
    if (action === "backup-schedule") {
      const enabled = argv.includes("--enabled"), disabled = argv.includes("--disabled");
      if (enabled === disabled) throw new Error("Choose exactly one of --enabled or --disabled.");
      const interval = flag("interval"), retentionRaw = flag("retention");
      if (!(interval === "daily" || interval === "weekly")) throw new Error("Choose --interval daily or --interval weekly.");
      if (!retentionRaw || !/^\d+$/.test(retentionRaw) || Number(retentionRaw) < 1 || Number(retentionRaw) > 100) throw new Error("--retention must be a whole number from 1 to 100.");
      const result = await api<{ enabled: boolean; intervalHours: number; retentionCount: number; nextRunAt: string | null }>(`${endpoint}/backup-schedule`, {
        method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled, intervalHours: interval === "weekly" ? 168 : 24, retentionCount: Number(retentionRaw) }),
      });
      console.log(`Automatic Minecraft backups ${result.enabled ? "enabled" : "paused"} (${result.intervalHours === 168 ? "weekly" : "daily"}, keep ${result.retentionCount})${result.nextRunAt ? `; next ${result.nextRunAt}` : ""}. Configure S3-compatible backup storage for off-node recovery copies.`);
      return 0;
    }
    if (action === "backup") {
      const note = flag("note");
      const result = await api<{ id: string; status: string }>(`${endpoint}/backups`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(note ? { note } : {}),
      });
      console.log(`Minecraft backup queued (${result.status}, ${result.id}). A live Java server briefly pauses autosave and flushes the world; a live Bedrock server is stopped cleanly during capture.`);
      return 0;
    }
    const backupId = argv[3];
    if (!backupId) throw new Error(`Usage: arcten minecraft ${action} <server-id> <backup-id> [confirmation flags]`);
    if (action === "restore-backup") {
      if (!argv.includes("--confirm") || !argv.includes("--target-consumers-stopped")) throw new Error("Usage: arcten minecraft restore-backup <server-id> <backup-id> --confirm --target-consumers-stopped");
      const result = await api<{ restoreId: string }>(`${endpoint}/backups/${encodeURIComponent(backupId)}/restore`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirm: true, targetConsumersStopped: true }),
      });
      console.log(`Minecraft restore queued (${result.restoreId}). This replaces the target server files; keep player traffic away until recovery is verified.`);
      return 0;
    }
    if (action === "recover-from-backup") {
      if (!argv.includes("--confirm") || !argv.includes("--source-fenced")) throw new Error("Usage: arcten minecraft recover-from-backup <target-server-id> <source-backup-id> --confirm --source-fenced");
      const result = await api<{ restoreId: string }>(`${endpoint}/restore-from-backup`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceBackupId: backupId, confirm: true, sourceFenced: true }),
      });
      console.log(`Cross-node Minecraft recovery queued (${result.restoreId}). Keep the source externally fenced, keep the prepared target stopped, and redirect player traffic only after verifying recovery.`);
      return 0;
    }
    if (!argv.includes("--confirm")) throw new Error("Deleting a Minecraft backup removes its local archive and any off-node copy. Pass --confirm.");
    await api(`${endpoint}/backups/${encodeURIComponent(backupId)}`, { method: "DELETE" });
    console.log(`Minecraft backup ${backupId} deletion queued.`);
    return 0;
  }
  if (argv[1] === "protect-backup" || argv[1] === "release-backup") {
    const serverId = argv[2], backupId = argv[3];
    if (!serverId || !backupId) throw new Error(`Usage: arcten minecraft ${argv[1]} <server-id> <backup-id> [--org <slug|id>]`);
    const org = await selectedOrganization();
    const result = await api<{ protectedAt: string | null }>(`/organizations/${org.id}/minecraft/servers/${encodeURIComponent(serverId)}/backups/${encodeURIComponent(backupId)}/protection`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ protected: argv[1] === "protect-backup" }),
    });
    console.log(result.protectedAt ? `Recovery point ${backupId} is protected from automatic retention.` : `Recovery point ${backupId} is released from retention protection.`);
    return 0;
  }
  if (argv[1] === "player-action") {
    const serverId = argv[2], action = argv[3], player = argv[4];
    const allowed = new Set(["kick", "ban", "pardon", "op", "deop", "allowlist_add", "allowlist_remove"]);
    if (!serverId || !action || !player || !allowed.has(action) || !/^[A-Za-z0-9_]{3,16}$/.test(player)) {
      throw new Error("Usage: arcten minecraft player-action <server-id> <kick|ban|pardon|op|deop|allowlist_add|allowlist_remove> <java-username> [--org <slug|id>]");
    }
    const org = await selectedOrganization();
    await api<{ sent: boolean }>(`/organizations/${org.id}/minecraft/servers/${encodeURIComponent(serverId)}/players/actions`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, player }),
    });
    console.log(`${action} command sent for ${player}. Check the server console for its response; delivery does not confirm the server applied the action.`);
    return 0;
  }
  if (argv[1] === "metrics") {
    const serverId = argv[2];
    if (!serverId) throw new Error("Usage: arcten minecraft metrics <server-id> [--minutes 5-1440] [--org <slug|id>]");
    const rawMinutes = flag("minutes") ?? "60";
    if (!/^\d+$/.test(rawMinutes) || Number(rawMinutes) < 5 || Number(rawMinutes) > 1440) throw new Error("--minutes must be a number from 5 to 1440.");
    const org = await selectedOrganization();
    const result = await api<{ points: { at: string; tickAt: string | null; players: number | null; cpuPercent: number | null; memoryUsedBytes: number | null; networkRxBytesPerSecond: number | null; networkTxBytesPerSecond: number | null; tps1m: number | null; tps5m: number | null; tps15m: number | null; msptMean: number | null; msptMin: number | null; msptMedian: number | null; msptP95: number | null; msptMax: number | null }[]; dataUsage: { byteLimit: number; inodeLimit: number; points: { at: string; usedBytes: number; inodeCount: number }[] } }>(
      `/organizations/${org.id}/minecraft/servers/${encodeURIComponent(serverId)}/metrics?minutes=${rawMinutes}`,
    );
    console.log(`Minecraft metrics · ${serverId} · last ${rawMinutes} minutes`);
    console.log("heartbeatAt\ttickSampleAt\tplayers\tcpu%\tmemoryBytes\tnetworkRxBytesPerSecond\tnetworkTxBytesPerSecond\ttps1m\ttps5mSpark\ttps15mSpark\tmsptMeanCommand\tmsptMinSpark\tmsptMedianSpark\tmsptP95Spark\tmsptMaxSpark");
    for (const p of result.points) console.log([
      p.at,
      p.tickAt ?? "",
      p.players ?? "",
      p.cpuPercent == null ? "" : p.cpuPercent.toFixed(1),
      p.memoryUsedBytes ?? "",
      p.networkRxBytesPerSecond == null ? "" : p.networkRxBytesPerSecond.toFixed(2),
      p.networkTxBytesPerSecond == null ? "" : p.networkTxBytesPerSecond.toFixed(2),
      p.tps1m == null ? "" : p.tps1m.toFixed(2),
      p.tps5m == null ? "" : p.tps5m.toFixed(2),
      p.tps15m == null ? "" : p.tps15m.toFixed(2),
      p.msptMean == null ? "" : p.msptMean.toFixed(2),
      p.msptMin == null ? "" : p.msptMin.toFixed(2),
      p.msptMedian == null ? "" : p.msptMedian.toFixed(2),
      p.msptP95 == null ? "" : p.msptP95.toFixed(2),
      p.msptMax == null ? "" : p.msptMax.toFixed(2),
    ].join("\t"));
    if (!result.points.length) console.log("No samples in this time window.");
    const usage = result.dataUsage.points.at(-1);
    if (usage) {
      console.log(`Persistent world storage · sampled ${usage.at}`);
      console.log(`Bytes\t${usage.usedBytes}\t/ ${result.dataUsage.byteLimit}`);
      console.log(`Inodes\t${usage.inodeCount}\t/ ${result.dataUsage.inodeLimit}`);
    } else {
      console.log("Persistent world storage usage is unavailable; verify the node quota helper is current and the server quota has been applied.");
    }
    return 0;
  }
  if (argv[1] !== "list") throw new Error("Usage: arcten minecraft <list|metrics|firewall|player-action|backups|backup|backup-schedule|restore-backup|recover-from-backup|delete-backup|protect-backup|release-backup> …");
  const org = await selectedOrganization();
  const result = await api<{ items: { id: string; name: string; kind: string; edition: string; softwareName: string; version: string; status: string; node: { name: string } | null; address: string | null; playersOnline: number | null; playersMax: number | null }[] }>("/organizations/" + org.id + "/minecraft/servers");
  console.log("Minecraft servers · " + org.name);
  for (const item of result.items) console.log([item.name, item.kind, item.edition, item.softwareName, item.version, item.status, item.node?.name ?? "unplaced", item.address ?? "", item.playersOnline == null ? "" : item.playersOnline + "/" + (item.playersMax ?? "?"), item.id].join("\t"));
  if (!result.items.length) console.log("No Minecraft servers.");
  return 0;
}

async function networks() {
  if (argv[1] === "diagnose") {
    const networkId = argv[2];
    if (!networkId) throw new Error("Usage: arcten networks diagnose <network-id> [--org <slug|id>]");
    const org = await selectedOrganization();
    const result = await api<{ checks: { id: string; target: string; label: string; status: "ok" | "warn" | "fail"; detail: string; fix?: string }[]; checkedAt: string }>(
      `/organizations/${org.id}/minecraft/networks/${encodeURIComponent(networkId)}/diagnose`,
      { method: "POST" },
    );
    console.log(`Network diagnostics · ${networkId} · ${result.checkedAt}`);
    console.log("status\ttarget\tcheck\tdetail");
    for (const check of result.checks) {
      console.log([check.status.toUpperCase(), check.target, check.label, check.detail].join("\t"));
      if (check.fix) console.log(`\tfix\t${check.fix}`);
    }
    const failed = result.checks.filter((check) => check.status === "fail").length;
    const warnings = result.checks.filter((check) => check.status === "warn").length;
    console.log(`\n${result.checks.length - failed - warnings} passed · ${warnings} warnings · ${failed} failed`);
    return failed ? 1 : 0;
  }
  if (argv[1] !== "list") throw new Error("Usage: arcten networks <list|diagnose> …");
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
  const [minecraft, databases, scheduledJobs] = await Promise.all([
    api<{ items: { backupId: string; serverName: string; edition: string; sizeBytes: number | null; protectedAt: string | null; createdAt: string }[] }>("/organizations/" + org.id + "/minecraft-backups"),
    api<{ items: { backupId: string; databaseName: string; engine: string; sizeBytes: number | null; protectedAt: string | null; createdAt: string }[] }>("/organizations/" + org.id + "/database-backups"),
    api<{ items: { backupId: string; serviceId: string; serviceName: string; scheduleId: string; scheduleName: string; sizeBytes: number | null; protectedAt: string | null; createdAt: string }[] }>("/organizations/" + org.id + "/scheduled-job-backups"),
  ]);
  console.log("Off-node backups · " + org.name);
  for (const item of minecraft.items) console.log(["minecraft", item.serverName, item.edition, item.sizeBytes ?? "", item.createdAt, item.protectedAt ? "protected" : "", item.backupId].join("\t"));
  for (const item of databases.items) console.log(["database", item.databaseName, item.engine, item.sizeBytes ?? "", item.createdAt, item.protectedAt ? "protected" : "", item.backupId].join("\t"));
  for (const item of scheduledJobs.items) console.log(["scheduled-workload", `${item.serviceName}/${item.scheduleName}`, "", item.sizeBytes ?? "", item.createdAt, item.protectedAt ? "protected" : "", item.backupId].join("\t"));
  if (!minecraft.items.length && !databases.items.length && !scheduledJobs.items.length) console.log("No off-node backups.");
  return 0;
}

async function alerts() {
  const subcommand = argv[1] ?? "list";
  const org = await selectedOrganization();
  if (subcommand === "list") {
    const status = flag("status") ?? "active";
    if (!(["active", "resolved", "all"] as const).includes(status as "active" | "resolved" | "all")) {
      throw new Error("Usage: arcten alerts list [--status active|resolved|all] [--org <slug|id>]");
    }
    const result = await api<{ items: {
      id: string; kind: string; severity: string; status: string; targetLabel: string; message: string;
      platformWide: boolean; firstSeenAt: string; lastSeenAt: string;
    }[] }>(`/organizations/${org.id}/alerts?status=${encodeURIComponent(status)}`);
    console.log(`Alerts · ${org.name} · ${status}`);
    for (const item of result.items) {
      console.log([item.severity.toUpperCase(), item.status, item.targetLabel, item.kind, item.lastSeenAt,
        item.platformWide ? "platform" : "", item.id, item.message].join("\t"));
    }
    if (!result.items.length) console.log("No alerts.");
    return 0;
  }
  if (subcommand === "acknowledge" || subcommand === "resolve") {
    const alertId = argv[2];
    if (!alertId) throw new Error(`Usage: arcten alerts ${subcommand} <alert-id> [--org <slug|id>]`);
    await api(`/organizations/${org.id}/alerts/${encodeURIComponent(alertId)}/${subcommand}`, { method: "POST" });
    console.log(`Alert ${alertId} ${subcommand === "acknowledge" ? "acknowledged" : "resolved"}.`);
    return 0;
  }
  throw new Error("Usage: arcten alerts <list|acknowledge|resolve> …");
}

async function monitoring() {
  if (argv[1] === "databases") {
    const org = await selectedOrganization();
    const result = await api<{ items: { databaseId: string; name: string; engine: string; state: string; receiveBytesPerSecond: number | null; transmitBytesPerSecond: number | null; sampledAt: string | null }[] }>(
      `/organizations/${encodeURIComponent(org.id)}/monitoring/database-traffic`,
    );
    console.log(`Dedicated database traffic · ${org.name}`);
    console.log("database\tengine\tstate\treceiveBytesPerSecond\ttransmitBytesPerSecond\tsampledAt");
    for (const item of result.items) console.log([
      `${item.name} (${item.databaseId})`, item.engine, item.state,
      item.receiveBytesPerSecond == null ? "unavailable" : item.receiveBytesPerSecond.toFixed(2),
      item.transmitBytesPerSecond == null ? "unavailable" : item.transmitBytesPerSecond.toFixed(2), item.sampledAt ?? "unavailable",
    ].join("\t"));
    if (!result.items.length) console.log("No visible dedicated databases with metrics permission.");
    console.log("Shared database pools are excluded because their container traffic cannot be attributed to one logical database.");
    return 0;
  }
  if (argv[1] !== "metrics") throw new Error("Usage: arcten monitoring <metrics|databases> [--org <slug|id>]");
  const org = await selectedOrganization();
  stdout.write(await apiText(`/organizations/${encodeURIComponent(org.id)}/monitoring/metrics`));
  return 0;
}

async function nodes() {
  const sub = argv[1];
  if (sub === "wireguard" && argv[2] === "reconcile") {
    const result = await api<{ batchId: string; overlayCidr: string; listenPort: number; items: { nodeId: string; nodeName: string; address: string; operationId: string; peers: number }[]; warning: string }>(
      "/nodes/wireguard/reconcile", { method: "POST" },
    );
    console.log(`WireGuard mesh update queued · ${result.overlayCidr} · UDP ${result.listenPort} · batch ${result.batchId}`);
    for (const item of result.items) console.log(`${item.nodeName}\t${item.address}\t${item.peers} peers\toperation ${item.operationId}`);
    console.log(result.warning);
    return 0;
  }
  if (sub === "list") {
    const result = await api<{ items: { name: string; status: string; publicIp: string | null; roles: string[]; agentVersion: string | null; facts: { buildxAvailable?: boolean; buildxVersion?: string } | null }[] }>("/nodes");
    console.log("Nodes\tstatus\troles\tpublic IP\tagent\tBuildx");
    for (const n of result.items) console.log(`${n.name}\t${n.status}\t${n.roles.join(",")}\t${n.publicIp ?? "no public IP"}\t${n.agentVersion ?? "agent pending"}\t${n.facts?.buildxAvailable ? n.facts.buildxVersion ?? "available" : "unavailable"}`);
    if (!result.items.length) console.log("No nodes.");
    return 0;
  }
  if (!["maintenance", "drain", "undrain", "hold", "channel"].includes(sub ?? "")) {
    throw new Error("Usage: arcten nodes <list|maintenance|drain|undrain|hold|channel|wireguard> …");
  }
  const nodeId = argv[2];
  if (!nodeId) throw new Error(`Usage: arcten nodes ${sub} <node-id>${sub === "maintenance" || sub === "hold" ? " <on|off>" : sub === "channel" ? " <stable|beta>" : ""}`);
  const node = await api<{ name: string; resourceVersion: number }>(`/nodes/${encodeURIComponent(nodeId)}`);
  let changes: Record<string, unknown>;
  if (sub === "maintenance" || sub === "hold") {
    const state = argv[3];
    if (state !== "on" && state !== "off") throw new Error(`Usage: arcten nodes ${sub} <node-id> <on|off>`);
    changes = sub === "maintenance" ? { maintenance: state === "on" } : { updateHold: state === "on" };
  } else if (sub === "channel") {
    const channel = argv[3];
    if (channel !== "stable" && channel !== "beta") throw new Error("Usage: arcten nodes channel <node-id> <stable|beta>");
    changes = { updateChannel: channel };
  } else {
    changes = sub === "drain" ? { draining: true } : { maintenance: false };
  }
  const updated = await api<{ name: string; status: string; resourceVersion: number }>(`/nodes/${encodeURIComponent(nodeId)}`, {
    method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ resourceVersion: node.resourceVersion, ...changes }),
  });
  console.log(`Node ${updated.name} updated: ${sub} → ${sub === "maintenance" || sub === "hold" ? argv[3] : sub === "channel" ? argv[3] : updated.status}.`);
  return 0;
}

async function logs() {
  const subcommand = argv[1] ?? "search";
  const org = await selectedOrganization();
  if (subcommand === "search") {
    const params = new URLSearchParams();
    if (flag("service")) params.set("serviceId", flag("service")!);
    if (flag("level")) params.set("level", flag("level")!);
    if (flag("min-level")) params.set("minLevel", flag("min-level")!);
    if (flag("stream")) params.set("stream", flag("stream")!);
    if (flag("search")) params.set("search", flag("search")!);
    if (flag("since")) params.set("since", flag("since")!);
    if (flag("until")) params.set("until", flag("until")!);
    const limit = flag("limit") ?? "50";
    params.set("limit", limit);
    if (flag("offset")) params.set("offset", flag("offset")!);
    const suffix = params.size ? `?${params}` : "";
    const result = await api<{ items: { id: number; serviceId: string; serviceName: string; occurredAt: string; stream: string; level: string; message: string; nodeName: string | null }[]; total: number }>(`/organizations/${org.id}/logs${suffix}`);
    console.log(`Logs · ${org.name} · ${result.total} total`);
    for (const entry of result.items) {
      const levelTag = entry.level.toUpperCase().padEnd(5);
      console.log(`${entry.occurredAt}\t${levelTag}\t${entry.stream}\t${entry.serviceName}\t${entry.nodeName ?? ""}\t${entry.message}`);
    }
    if (!result.items.length) console.log("No log entries match the query.");
    return 0;
  }
  if (subcommand === "retention") {
    const days = flag("days");
    if (days) {
      if (!/^\d+$/.test(days) || Number(days) < 1 || Number(days) > 365) throw new Error("--days must be a whole number from 1 to 365.");
      const result = await api<{ retentionDays: number }>(`/organizations/${org.id}/log-retention`, {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ retentionDays: Number(days) }),
      });
      console.log(`Log retention set to ${result.retentionDays} days.`);
    } else {
      const result = await api<{ retentionDays: number; updatedAt: string | null }>(`/organizations/${org.id}/log-retention`);
      console.log(`Log retention: ${result.retentionDays} days${result.updatedAt ? ` (updated ${result.updatedAt})` : ""}.`);
    }
    return 0;
  }
  throw new Error("Usage: arcten logs <search|retention> [--service <id>] [--level debug|info|warn|error|fatal] [--min-level <level>] [--stream stdout|stderr] [--search <text>] [--since <iso>] [--until <iso>] [--limit 1-500] [--offset n]");
}

async function alertRules() {
  const subcommand = argv[1] ?? "list";
  const org = await selectedOrganization();
  const endpoint = `/organizations/${org.id}/alert-rules`;
  if (subcommand === "list") {
    const result = await api<{ items: { id: string; name: string; enabled: boolean; conditionType: string; targetType: string; targetId: string | null; severity: string; cooldownMinutes: number; lastTriggeredAt: string | null }[] }>(endpoint);
    console.log(`Alert rules · ${org.name}`);
    for (const rule of result.items) {
      console.log(`${rule.enabled ? "ON " : "OFF"}\t${rule.severity.toUpperCase()}\t${rule.conditionType}\t${rule.targetType}${rule.targetId ? ` (${rule.targetId})` : ""}\t${rule.cooldownMinutes}m cooldown\t${rule.name}\t${rule.id}`);
    }
    if (!result.items.length) console.log("No alert rules.");
    return 0;
  }
  if (subcommand === "create") {
    const name = flag("name"), condition = flag("condition"), target = flag("target-type");
    if (!name || !condition || !target) throw new Error("Usage: arcten alert-rules create --name <name> --condition <type> --target-type <type> [--target-id <id>] [--threshold <number>] [--severity info|warning|critical] [--cooldown 1-1440] [--channels <id,id,...>]");
    const channelsRaw = flag("channels");
    const channels = channelsRaw ? channelsRaw.split(",").map((c) => c.trim()).filter(Boolean) : [];
    const result = await api<{ id: string; name: string }>(endpoint, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name,
        conditionType: condition,
        targetType: target,
        targetId: flag("target-id") ?? null,
        ...(flag("threshold") !== undefined ? { threshold: { value: Number(flag("threshold")) } } : {}),
        severity: flag("severity") ?? "warning",
        cooldownMinutes: Number(flag("cooldown") ?? "15"),
        notifyChannels: channels,
      }),
    });
    console.log(`Alert rule "${result.name}" created (${result.id}).`);
    return 0;
  }
  if (subcommand === "update") {
    const ruleId = argv[2];
    if (!ruleId) throw new Error("Usage: arcten alert-rules update <rule-id> [--name <name>] [--enabled|--disabled] [--condition <type>] [--target-type <type>] [--target-id <id>] [--threshold <number>] [--severity <level>] [--cooldown <minutes>] [--channels <id,id,...>]");
    const patch: Record<string, unknown> = {};
    if (flag("name") !== undefined) patch.name = flag("name");
    if (flag("severity") !== undefined) patch.severity = flag("severity");
    if (flag("cooldown") !== undefined) patch.cooldownMinutes = Number(flag("cooldown"));
    if (flag("condition") !== undefined) patch.conditionType = flag("condition");
    if (flag("target-type") !== undefined) patch.targetType = flag("target-type");
    if (flag("target-id") !== undefined) patch.targetId = flag("target-id");
    if (flag("threshold") !== undefined) patch.threshold = { value: Number(flag("threshold")) };
    if (argv.includes("--enabled")) patch.enabled = true;
    if (argv.includes("--disabled")) patch.enabled = false;
    if (flag("channels") !== undefined) patch.notifyChannels = flag("channels")!.split(",").map((c) => c.trim()).filter(Boolean);
    if (!Object.keys(patch).length) throw new Error("Provide at least one field to update.");
    await api(endpoint + `/${encodeURIComponent(ruleId)}`, {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(patch),
    });
    console.log(`Alert rule ${ruleId} updated.`);
    return 0;
  }
  if (subcommand === "delete") {
    const ruleId = argv[2];
    if (!ruleId || !argv.includes("--confirm")) throw new Error("Usage: arcten alert-rules delete <rule-id> --confirm");
    await api(endpoint + `/${encodeURIComponent(ruleId)}`, { method: "DELETE" });
    console.log(`Alert rule ${ruleId} deleted.`);
    return 0;
  }
  throw new Error("Usage: arcten alert-rules <list|create|update|delete> ...");
}

async function audit() {
  if (argv[1] && argv[1] !== "list") throw new Error("Usage: arcten audit list [--action <prefix>] [--outcome success|failure|denied] [--actor <text>] [--target-type <type>] [--since <iso>] [--until <iso>] [--search <text>] [--limit n] [--offset n]");
  const org = await selectedOrganization();
  const params = new URLSearchParams();
  if (flag("action")) params.set("action", flag("action")!);
  if (flag("outcome")) params.set("outcome", flag("outcome")!);
  if (flag("actor")) params.set("actor", flag("actor")!);
  if (flag("target-type")) params.set("targetType", flag("target-type")!);
  if (flag("since")) params.set("since", flag("since")!);
  if (flag("until")) params.set("until", flag("until")!);
  if (flag("search")) params.set("search", flag("search")!);
  const limit = flag("limit") ?? "50";
  params.set("limit", limit);
  if (flag("offset")) params.set("offset", flag("offset")!);
  const suffix = params.size ? `?${params}` : "";
  const result = await api<{ items: { id: string; occurredAt: string; actor: string; action: string; targetType: string; targetId: string | null; outcome: string; ipAddress: string | null; via: { name: string } | null; metadata: Record<string, unknown> }[]; total: number }>(`/organizations/${org.id}/audit-events${suffix}`);
  console.log(`Audit log · ${org.name} · ${result.total} total`);
  for (const event of result.items) {
    console.log(`${event.occurredAt}\t${event.outcome.toUpperCase()}\t${event.actor}${event.via ? ` (through ${event.via.name})` : ""}\t${event.action}\t${event.targetType}${event.targetId ? ` ${event.targetId}` : ""}\t${event.ipAddress ?? ""}`);
  }
  if (!result.items.length) console.log("No audit events match the query.");
  return 0;
}

async function providers() {
  const org = await selectedOrganization();
  const sub = argv[1];
  if (sub === "list" || !sub) {
    const conns = await api<any[]>(`/organizations/${org.id}/providers/connections`);
    if (!conns.length) { console.log("No hosting provider connections."); return 0; }
    console.log("Provider connections:");
    for (const c of conns) {
      console.log(`  ${c.id}  ${c.label}  ${c.providerType}  ${c.status}${c.accountName ? `  (${c.accountName})` : ""}`);
    }
    return 0;
  }
  if (sub === "servers") {
    const connId = argv[2];
    const query = connId ? `?connectionId=${connId}` : "";
    const servers = await api<any[]>(`/organizations/${org.id}/providers/servers${query}`);
    if (!servers.length) { console.log("No discovered external servers."); return 0; }
    console.log("External servers:");
    for (const s of servers) {
      console.log(`  ${s.id}  ${s.name}  ${s.status}  ${s.edition}  ${s.software ?? ""}  ${s.address ? `${s.address}:${s.port}` : ""}`);
    }
    return 0;
  }
  if (sub === "validate") {
    const connId = argv[2];
    if (!connId) { console.error("Usage: arcten providers validate <connection-id>"); return 1; }
    const result = await api<{ valid: boolean; accountId: string | null; accountName: string | null; error: string | null }>(`/organizations/${org.id}/providers/connections/${connId}/validate`, { method: "POST" });
    console.log(result.valid ? `Valid: ${result.accountName ?? result.accountId}` : `Invalid: ${result.error}`);
    return result.valid ? 0 : 1;
  }
  if (sub === "discover") {
    const connId = argv[2];
    if (!connId) { console.error("Usage: arcten providers discover <connection-id>"); return 1; }
    const servers = await api<any[]>(`/organizations/${org.id}/providers/connections/${connId}/discover`, { method: "POST" });
    console.log(`Discovered ${servers.length} servers.`);
    for (const s of servers) {
      console.log(`  ${s.externalId}  ${s.name}  ${s.status}`);
    }
    return 0;
  }
  console.error("Usage: arcten providers <list|servers|validate|discover> [args]");
  return 1;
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
  alerts,
  monitoring,
  nodes,
  logs,
  "alert-rules": alertRules,
  audit,
  providers,
  async release() {
    const sub = argv[1];
    if (sub === "keygen") {
      const out = flag("out") ?? ".";
      mkdirSync(out, { recursive: true });
      const priv = path.join(out, "arcten-release.key");
      if (existsSync(priv)) { console.error(`${priv} already exists; refusing to overwrite a signing key.`); return 1; }
      const k = generateSigningKey();
      writeFileSync(priv, k.privateKeyPem, { mode: 0o600 });
      writeFileSync(path.join(out, "arcten-release.pub"), k.publicKeyPem);
      console.log(`Key ID     ${k.keyId}`);
      console.log(`Private    ${priv}  (keep it offline; anyone with it can push code to your nodes)`);
      console.log(`Public     ${path.join(out, "arcten-release.pub")}  (add it under Nodes → Agent updates)`);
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
      const embedded = /AGENT_VERSION = "([^"]+)"/.exec(files["arcten-agent.mjs"]!.toString())?.[1];
      if (embedded && embedded !== version) { console.error(`The agent bundle reports version ${embedded}, not ${version}. Rebuild it, or pass --version ${embedded}.`); return 1; }
      const pkg = createPackage({ privateKeyPem: readFileSync(keyFile, "utf8"), version, channel, files, notes: flag("notes") });
      const out = flag("out") ?? `arcten-agent-${version}.arcten-release.json`;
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
  console.log(`Usage: arcten <command>\n\nCommands:\n  login --org <slug|id>   Sign in and create an organisation-scoped 90-day token\n  logout                   Revoke the saved API token\n  status                   Check control plane health\n  projects list            List projects\n  services list            List services\n  services deploy <id>     Deploy latest source\n  services start <id>      Start a service\n  services stop <id>       Stop a service\n  services restart <id>    Restart a service\n  services logs <id>       Show recent runtime logs (--tail 1-2000)\n  services revisions <id>  List deployable revisions\n  services rollback <id> <revision>  Roll back to a revision
  services failover status <id>  Show cold-failover eligibility and attempts
  services failover on <id> --delay-minutes 1-60  Enable stateless web failover
  services failover off <id>  Disable service failover
  services failover retry <id>  Retry after fixing a blocked failover\n  services volume backups <id>  List persistent volume backups and recoveries\n  services volume backup <id>  Create an off-node backup (service must be stopped)\n  services volume backup-schedule <id> --enabled|--disabled --interval daily|weekly --retention 1-100  Configure automatic copies\n  services volume protect-backup|release-backup <id> <backup-id>  Preserve or release a recovery point\n  services volume delete-backup <id> <backup-id> --confirm  Delete a recovery copy\n  services volume recover-from-backup <target-id> <backup-id> --confirm --target-stopped-and-empty  Recover onto another node\n  services schedule list <id>  List schedules and recent run output\n  services schedule usage <service-id> <schedule-id>  Sample persistent data usage (requires files.view)\n  services schedule create <id>  Create a scheduled command (--max-concurrent 1-10)\n  services schedule update <id> <schedule-id>  Update a schedule\n  services schedule run <id> <schedule-id>  Run a scheduled command now\n  services schedule delete <id> <schedule-id> --confirm  Delete schedule and run history\n  services schedule backup-schedule <id> <schedule-id> --enabled|--disabled --interval daily|weekly --retention 1-100  Configure data backups\n  services schedule backup <id> <schedule-id>  Create a manual off-node data backup\n  services schedule restore <id> <schedule-id> <backup-id> --confirm  Restore schedule data\n  services schedule delete-backup <id> <schedule-id> <backup-id> --confirm  Delete an off-node copy\n  services schedule recover-from-backup <target-id> <schedule-id> <backup-id> --confirm --source-quiesced  Recover onto another node\n  services database-bindings list <id>  List managed database bindings\n  services database-bindings set <id> <env-key> <database-id>  Bind a database endpoint\n  services database-bindings remove <id> <env-key>  Disable a database binding\n  databases list           List managed databases\n  databases start <id>     Start a dedicated database\n  databases stop <id>      Stop a dedicated database\n  databases restart <id>   Restart a dedicated database\n  databases replication <id>  Show PostgreSQL standby status and lag\n  databases replicate <id> <node-id>  Create a PostgreSQL standby on another node\n  databases promote-replica <id> --confirm-source-fenced --accept-possible-data-loss  Promote a standby\n  databases discard-replica <id> --confirm  Remove a failed standby\n  databases backups <id>  List backups and restore history\n  databases backup-schedule <id> --enabled|--disabled --interval daily|weekly --retention 1-100  Configure automatic backups\n  databases backup <id>  Create a manual off-node backup\n  databases restore-backup <id> <backup-id> --confirm --target-consumers-stopped  Restore over a database\n  databases recover-from-backup <target-id> <backup-id> --confirm --target-consumers-stopped --source-fenced  Recover onto another node\n  databases delete-backup <id> <backup-id> --confirm  Delete a backup copy\n  minecraft list           List Minecraft servers\n  minecraft metrics <id>   Show TPS and Spark MSPT distribution (--minutes 5-1440)\n  minecraft backups <id>  List archives and schedule\n  minecraft backup <id>  Queue a consistent backup (--note <text>)\n  minecraft backup-schedule <id> --enabled|--disabled --interval daily|weekly --retention 1-100\n  minecraft restore-backup <id> <backup-id> --confirm --target-consumers-stopped\n  minecraft recover-from-backup <target-id> <source-backup-id> --confirm --source-fenced\n  minecraft delete-backup <id> <backup-id> --confirm\n  minecraft player-action <id> <action> <username>  Run an audited Java player action\n  networks list            List Minecraft networks\n  networks diagnose <id>   Verify proxy and backend connectivity and security (requires network.manage)\n  backups list             List off-node backups\n  alerts list              List current alerts (--status active|resolved|all)\n  alerts acknowledge <id>  Acknowledge an alert\n  alerts resolve <id>      Resolve an alert\n  nodes list               List nodes\n  nodes wireguard reconcile  Allocate addresses and queue opted-in mesh peers\n  nodes maintenance <id> <on|off>  Enter or leave maintenance\n  nodes drain <id>         Stop new placements on a node\n  nodes undrain <id>       Resume node placements\n  nodes hold <id> <on|off> Hold or resume automatic agent updates\n  nodes channel <id> <stable|beta>  Select agent update channel\n  logs search              Search centralized logs (--service, --level, --search, --since, --until)\n  logs retention           View or set log retention policy (--days 1-365)\n  alert-rules list         List alert rules\n  alert-rules create       Create an alert rule (--name, --condition, --target-type)\n  alert-rules update <id>  Update a rule (--enabled/--disabled, --severity, --cooldown)\n  alert-rules delete <id>  Delete a rule (--confirm)\n  audit list               Search audit events (--action, --outcome, --actor, --search)\n  providers list           List provider connections\n  providers servers [id]   List discovered external servers\n  providers validate <id>  Validate a provider connection\n  providers discover <id>  Discover servers from a connection\n  version                  Print CLI version\n  release keygen           Create a release signing key\n  release pack             Sign an agent build for auto-update\n\nLogin defaults to read-only scopes. Set --scopes org.read,project.read,service.view,service.deploy to choose a permission set. Use --org <slug|id> when your account has multiple organisations.\nSet ARCTEN_URL to point at your panel (default ${baseUrl()}). Set ARCTEN_TOKEN to use a token without saving it locally.`);
  console.log("\nRecovery point protection: services schedule protect-backup|release-backup <service-id> <schedule-id> <backup-id>; databases protect-backup|release-backup <database-id> <backup-id>; minecraft protect-backup|release-backup <server-id> <backup-id>.");
  console.log("Service ports: arcten services ports list <id> | add <id> --container-port <port> [--host-port <port>] [--protocol tcp|udp] [--exposure private|public] | release <id> <port-id>");
  console.log("Service domains: arcten services domains list <id> | add <id> --hostname <domain> [--http-only] [--redirect-to <domain>] | verify <id> <domain-id> | remove <id> <domain-id>");
  console.log("Service SFTP: arcten services sftp targets <service-id> | list|create|revoke <service-id> <schedule-id> [...] | volume-list|volume-create <service-id> [...] | volume-revoke <service-id> <credential-id> --confirm");
  console.log("Database failover: arcten databases auto-failover <database-id> <on|off>; enabling requires --accept-possible-data-loss.");
  console.log("Monitoring: arcten monitoring metrics [--org <slug|id>] prints the Prometheus scrape; monitoring databases shows dedicated database traffic rates.");
  console.log("Logs: arcten logs search [--service <id>] [--level <level>] [--min-level <level>] [--stream stdout|stderr] [--search <text>] [--since <iso>] [--until <iso>] [--limit 1-500]");
  console.log("Log retention: arcten logs retention [--days 1-365] [--org <slug|id>]");
  console.log("Alert rules: arcten alert-rules <list|create|update|delete> [--name <name>] [--condition <type>] [--target-type <type>] [--threshold <number>] [--severity info|warning|critical] [--cooldown 1-1440]");
  console.log("Audit log: arcten audit [list] [--action <prefix>] [--outcome success|failure|denied] [--actor <text>] [--target-type <type>] [--since <iso>] [--until <iso>] [--search <text>]");
  process.exit(cmd === "help" || cmd === "--help" ? 0 : 1);
}
try { process.exit(await commands[cmd]!()); }
catch (err) { console.error(`arcten ${cmd}: ${(err as Error).message}`); process.exit(1); }
