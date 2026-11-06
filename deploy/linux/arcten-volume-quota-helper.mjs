#!/usr/bin/env node
// Narrow root helper for XFS project quotas on scheduled-workload data folders.
// Requests arrive only over a systemd-owned Unix socket restricted to arcten-agent.
import { createHash, randomUUID } from "node:crypto";
import { chownSync, closeSync, existsSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawnSync } from "node:child_process";

const stateDir = path.resolve(process.env.ARCTEN_AGENT_STATE || "/var/lib/arcten-agent");
const registryDir = "/var/lib/arcten-volume-quota";
const registryFile = path.join(registryDir, "projects.json");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_BYTES = 2 * 1024 * 1024 * 1024 * 1024;
const MAX_DATABASE_BYTES = 64 * 1024 * 1024 * 1024 * 1024;
const MAX_INODES = 10_000_000;

function mountFor(target) {
  const rows = readFileSync("/proc/mounts", "utf8").split(/\r?\n/).flatMap((line) => {
    const fields = line.split(" ");
    if (fields.length < 4) return [];
    const decode = (value) => value.replace(/\\040/g, " ").replace(/\\011/g, "\t").replace(/\\134/g, "\\");
    return [{ path: decode(fields[1]), type: fields[2], options: fields[3] }];
  });
  return rows.filter((row) => target === row.path || target.startsWith(row.path.endsWith("/") ? row.path : `${row.path}/`))
    .sort((a, b) => b.path.length - a.path.length)[0] ?? null;
}

function statusFor(target = stateDir) {
  if (process.platform !== "linux") return { supported: false, reason: "Persistent-volume quotas require a Linux XFS data filesystem." };
  if (!/^[A-Za-z0-9_./-]+$/.test(target)) return { supported: false, reason: "The data path contains characters which XFS project configuration cannot safely represent." };
  const mount = mountFor(target);
  if (mount?.type !== "xfs") return { supported: false, reason: "Persistent-volume quotas currently require an XFS data filesystem." };
  if (!/(?:^|,)(?:pquota|prjquota)(?:,|$)/.test(mount.options)) return { supported: false, reason: "The XFS data filesystem must be mounted with pquota or prjquota." };
  const bin = spawnSync("xfs_quota", ["-V"], { encoding: "utf8", timeout: 5000 });
  if (bin.error || bin.status !== 0) return { supported: false, reason: "Install xfsprogs so the xfs_quota utility is available." };
  return { supported: true, reason: "" };
}

function databaseVolumeStatus() {
  const dockerRoot = process.env.ARCTEN_DOCKER_ROOT;
  if (typeof dockerRoot !== "string" || !dockerRoot || !/^[A-Za-z0-9_./-]+$/.test(dockerRoot)) {
    return { databaseVolumeQuotaSupported: false, databaseVolumeQuotaReason: "The configured Docker data root is unavailable or contains unsupported characters." };
  }
  const status = statusFor(path.join(path.resolve(dockerRoot), "volumes"));
  return { databaseVolumeQuotaSupported: status.supported, databaseVolumeQuotaReason: status.reason };
}

function jsonFile(file, fallback) {
  if (!existsSync(file)) return fallback;
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { throw new Error("The quota registry is unreadable or invalid; refusing to change project assignments."); }
}

function atomicWrite(file, value, mode = 0o644) {
  // /etc is read-only under ProtectSystem=strict; only /etc/projects and /etc/projid themselves are
  // writable (bind-mounted by systemd), so they can't be replaced by rename. Rewrite those in place.
  if (file.startsWith("/etc/")) {
    const fd = openSync(file, "r+");
    try {
      ftruncateSync(fd, 0);
      writeSync(fd, value, 0, "utf8");
      fsyncSync(fd);
    } finally { closeSync(fd); }
    return;
  }
  const tmp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(tmp, value, { mode });
  renameSync(tmp, file);
}

function projectUsage(projectId, mountPath, kind) {
  // `report` prints one row per project ("#<id> used soft hard ..."); `quota` prints a filesystem
  // column first instead, and nothing at all for a project with no usage yet.
  const result = spawnSync("xfs_quota", ["-x", "-c", `report -p -${kind} -n -N`, mountPath], { encoding: "utf8", timeout: 10_000 });
  if (result.error || result.status !== 0) throw new Error(`Could not read XFS ${kind === "b" ? "byte" : "inode"} quota usage: ${(result.stderr || result.error?.message || "xfs_quota failed").trim()}`);
  const row = (result.stdout || "").split(/\r?\n/).map((line) => line.trim().split(/\s+/))
    .find((fields) => fields[0] === `#${projectId}` || fields[0] === String(projectId));
  if (!row) return 0; // No accounting row yet: nothing written under this project.
  const used = Number(row[1]);
  if (!Number.isSafeInteger(used) || used < 0) throw new Error(`XFS quota report had an unreadable row for project ${projectId}: ${row.join(" ").slice(0, 200)}`);
  return used;
}

function ensureProjectFiles(name, id, root) {
  const projectsFile = "/etc/projects", projidFile = "/etc/projid";
  const projects = existsSync(projectsFile) ? readFileSync(projectsFile, "utf8") : "";
  const projids = existsSync(projidFile) ? readFileSync(projidFile, "utf8") : "";
  const projectLines = projects.split(/\r?\n/).filter(Boolean);
  const projidLines = projids.split(/\r?\n/).filter(Boolean);
  const occupiedId = projectLines.find((line) => Number(line.split(":", 1)[0]) === id);
  const occupiedPath = projectLines.find((line) => line.slice(line.indexOf(":") + 1) === root);
  const occupiedName = projidLines.find((line) => line.split(":", 1)[0] === name);
  const occupiedNameId = projidLines.find((line) => Number(line.slice(line.indexOf(":") + 1)) === id);
  if ((occupiedId && occupiedId !== `${id}:${root}`) || (occupiedPath && occupiedPath !== `${id}:${root}`)
    || (occupiedName && occupiedName !== `${name}:${id}`) || (occupiedNameId && occupiedNameId !== `${name}:${id}`)) {
    throw new Error("XFS project identifier conflicts with an existing host project quota.");
  }
  if (!occupiedId) atomicWrite(projectsFile, `${projects}${projects && !projects.endsWith("\n") ? "\n" : ""}${id}:${root}\n`);
  if (!occupiedName) atomicWrite(projidFile, `${projids}${projids && !projids.endsWith("\n") ? "\n" : ""}${name}:${id}\n`);
}

function quotaIdentity(input) {
  if (input.kind === "minecraft") {
    const { serverId } = input;
    if (typeof serverId !== "string" || !UUID.test(serverId)) throw new Error("Invalid Minecraft server identity.");
    const root = path.resolve(stateDir, "minecraft", serverId, "data");
    if (!root.startsWith(`${path.resolve(stateDir, "minecraft")}${path.sep}`) || !/^[A-Za-z0-9_./-]+$/.test(root)) throw new Error("Minecraft data path is not valid for XFS project quotas.");
    return { key: `minecraft:${serverId}`, root, label: "Minecraft data" };
  }
  const { serviceId, scheduleId } = input;
  if (typeof serviceId !== "string" || !UUID.test(serviceId) || typeof scheduleId !== "string" || !UUID.test(scheduleId)) throw new Error("Invalid scheduled-workload identity.");
  const root = path.resolve(stateDir, "volumes", serviceId, scheduleId);
  if (!root.startsWith(`${path.resolve(stateDir, "volumes")}${path.sep}`) || !/^[A-Za-z0-9_./-]+$/.test(root)) throw new Error("Scheduled data path is not valid for XFS project quotas.");
  return { key: `${serviceId}:${scheduleId}`, root, label: "Scheduled data" };
}

function databaseVolumeIdentity(input) {
  const { ownerType, ownerId } = input;
  if (!["database", "database_server"].includes(ownerType) || typeof ownerId !== "string" || !UUID.test(ownerId)) {
    throw new Error("Invalid database volume identity.");
  }
  const dockerRoot = path.resolve(process.env.ARCTEN_DOCKER_ROOT || "");
  if (!dockerRoot || dockerRoot === path.resolve(".")) throw new Error("The configured Docker data root is unavailable.");
  const volumeName = `ls-db-vol-${ownerId.slice(0, 12)}`;
  const inspected = spawnSync("docker", ["volume", "inspect", "--format", "{{json .}}", volumeName], { encoding: "utf8", timeout: 10_000 });
  if (inspected.error || inspected.status !== 0) throw new Error(`Could not inspect database volume ${volumeName}: ${(inspected.stderr || inspected.error?.message || "docker volume inspect failed").trim()}`);
  let volume;
  try { volume = JSON.parse((inspected.stdout || "").trim()); } catch { throw new Error("Docker returned invalid database volume metadata."); }
  const expectedRoot = path.join(dockerRoot, "volumes");
  const expectedPath = path.join(expectedRoot, volumeName, "_data");
  const root = path.resolve(volume.Mountpoint || "");
  if (volume.Name !== volumeName || volume.Driver !== "local" || root !== expectedPath || !root.startsWith(`${expectedRoot}${path.sep}`)) {
    throw new Error("The database data volume is not the expected Docker local volume; refusing to change its quota.");
  }
  return { key: `${ownerType}:${ownerId}`, root, label: "Database data", baseRoot: expectedRoot };
}

function quotaApply(input) {
  const { bytes, inodes } = input;
  const maxBytes = input.kind === "database" ? MAX_DATABASE_BYTES : MAX_BYTES;
  if (!Number.isSafeInteger(bytes) || bytes < 64 * 1024 * 1024 || bytes > maxBytes) throw new Error(`Byte quota must be between 64 MiB and ${input.kind === "database" ? "64 TiB" : "2 TiB"}.`);
  if (!Number.isSafeInteger(inodes) || inodes < 1000 || inodes > MAX_INODES) throw new Error("Inode quota must be between 1,000 and 10,000,000.");
  const { key, root, label, baseRoot = stateDir } = input.kind === "database" ? databaseVolumeIdentity(input) : quotaIdentity(input);
  const s = statusFor(root);
  if (!s.supported) throw new Error(s.reason);
  const actual = path.resolve(root);
  let cursor = actual;
  const boundary = path.resolve(baseRoot);
  if (!actual.startsWith(`${boundary}${path.sep}`)) throw new Error("Quota data path is outside its permitted root.");
  while (cursor.startsWith(boundary)) {
    const info = lstatSync(cursor);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Quota data path must contain only real directories, not symbolic links.");
    if (cursor === boundary) break;
    cursor = path.dirname(cursor);
  }
  const { dev, ino } = lstatSync(actual);
  mkdirSync(registryDir, { recursive: true, mode: 0o700 });
  const registry = jsonFile(registryFile, { nextId: 2_000_000_000, entries: {} });
  registry.entries ??= {};
  let project = registry.entries[key];
  if (!project) {
    let id = Number(registry.nextId ?? 2_000_000_000);
    const used = new Set(Object.values(registry.entries).map((entry) => entry.id));
    while (id > 1_000_000 && used.has(id)) id--;
    if (id <= 1_000_000) throw new Error("No XFS project identifiers are available.");
    project = { id, name: `arcten_${id}`, path: actual, dev, ino, initialized: false };
    registry.entries[key] = project;
    registry.nextId = id - 1;
    // Reserve the identity before editing host project files or recursively
    // assigning a potentially large world. Retries then reuse the same ID.
    atomicWrite(registryFile, `${JSON.stringify(registry, null, 2)}\n`, 0o600);
  }
  if (project.path !== actual) throw new Error("The saved quota identity points at a different data directory.");
  // Database-server data is customer data shared by multiple logical databases.
  // Never shrink its hard limit automatically when a database is removed.
  const effectiveBytes = key.startsWith("database:") || key.startsWith("database_server:") ? Math.max(bytes, Number(project.bytes) || 0) : bytes;
  const effectiveInodes = key.startsWith("database:") || key.startsWith("database_server:") ? Math.max(inodes, Number(project.inodes) || 0) : inodes;
  ensureProjectFiles(project.name, project.id, actual);
  if (!project.initialized || String(project.dev) !== String(dev) || String(project.ino) !== String(ino)) {
    const assign = spawnSync("xfs_quota", ["-x", "-c", `project -s -p ${actual} ${project.id}`, mountFor(actual).path], { encoding: "utf8", timeout: 120_000 });
    if (assign.error || assign.status !== 0) throw new Error(`Could not assign the XFS project to the data directory: ${(assign.stderr || assign.error?.message || "xfs_quota failed").trim()}`);
    project.dev = dev; project.ino = ino; project.initialized = true;
    atomicWrite(registryFile, `${JSON.stringify(registry, null, 2)}\n`, 0o600);
  }
  if (key.startsWith("database:") || key.startsWith("database_server:")) {
    const usedBytes = projectUsage(project.id, mountFor(actual).path, "b") * 1024;
    const usedInodes = projectUsage(project.id, mountFor(actual).path, "i");
    if (usedBytes > effectiveBytes || usedInodes > effectiveInodes) throw new Error("Existing database data exceeds the requested byte or inode quota; refusing to apply a lower cap that could interrupt database writes. Increase the reservation before retrying.");
  }
  const limit = spawnSync("xfs_quota", ["-x", "-c", `limit -p bhard=${effectiveBytes} ihard=${effectiveInodes} ${project.id}`, mountFor(actual).path], { encoding: "utf8", timeout: 30_000 });
  if (limit.error || limit.status !== 0) throw new Error(`Could not enforce the XFS byte and inode limits: ${(limit.stderr || limit.error?.message || "xfs_quota failed").trim()}`);
  project.bytes = effectiveBytes;
  project.inodes = effectiveInodes;
  atomicWrite(registryFile, `${JSON.stringify(registry, null, 2)}\n`, 0o600);
  return { supported: true, bytes: effectiveBytes, inodes: effectiveInodes, enforcement: "xfs-project-quota", resource: label };
}

function quotaClear(input) {
  const { key, root } = input.kind === "database" ? databaseVolumeIdentity(input) : quotaIdentity(input);
  const registry = jsonFile(registryFile, { entries: {} });
  const project = registry.entries?.[key];
  if (!project) return { cleared: true, changed: false };
  if (project.path !== root) throw new Error("The saved quota identity points at a different data directory.");
  const s = statusFor(project.path);
  if (!s.supported) return { cleared: true, changed: false, reason: s.reason };
  const limit = spawnSync("xfs_quota", ["-x", "-c", `limit -p bhard=0 ihard=0 ${project.id}`, mountFor(project.path).path], { encoding: "utf8", timeout: 30_000 });
  if (limit.error || limit.status !== 0) throw new Error(`Could not remove the XFS byte and inode limits: ${(limit.stderr || limit.error?.message || "xfs_quota failed").trim()}`);
  return { cleared: true, changed: true };
}

function quotaUsage(input) {
  const { key, root } = quotaIdentity({ ...input, kind: "minecraft" });
  const registry = jsonFile(registryFile, { entries: {} });
  const project = registry.entries?.[key];
  if (!project?.initialized) return { initialized: false };
  if (project.path !== root) throw new Error("The saved quota identity points at a different data directory.");
  const current = lstatSync(root);
  if (!current.isDirectory() || current.isSymbolicLink() || String(project.dev) !== String(current.dev) || String(project.ino) !== String(current.ino)) {
    throw new Error("The Minecraft data directory changed after its quota was assigned; apply the quota again before reporting usage.");
  }
  const s = statusFor(root);
  if (!s.supported) throw new Error(s.reason);
  const mount = mountFor(root);
  const usedBlocks = projectUsage(project.id, mount.path, "b"); // xfs_quota reports block usage in 1 KiB units.
  const inodeCount = projectUsage(project.id, mount.path, "i");
  const usedBytes = usedBlocks * 1024;
  if (!Number.isSafeInteger(usedBytes)) throw new Error("XFS byte usage exceeds the safe integer range.");
  return { initialized: true, usedBytes, inodeCount };
}

function volumeChown(input) {
  // Docker chowns a fresh named volume to the image's user; bind mounts do not, so a container whose
  // user is not the agent account (an image with no USER runs as root) cannot write its own volume.
  // Only the service's own data directory, under the agent state volumes root, may be chowned.
  const uid = Number(input.uid);
  const gid = Number(input.gid);
  if (!Number.isSafeInteger(uid) || uid < 0 || uid > 2_147_483_647
    || !Number.isSafeInteger(gid) || gid < 0 || gid > 2_147_483_647) {
    throw new Error("Service volume owner uid and gid must be integers between 0 and 2147483647.");
  }
  const { root } = quotaIdentity(input);
  const actual = path.resolve(root);
  const boundary = path.resolve(stateDir, "volumes");
  if (!actual.startsWith(`${boundary}${path.sep}`)) throw new Error("Volume path is outside its permitted root.");
  // Reject symlinks anywhere between the volumes root and the target so the chown cannot be redirected.
  let cursor = actual;
  while (cursor.startsWith(boundary)) {
    const info = lstatSync(cursor);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Volume path must contain only real directories, not symbolic links.");
    if (cursor === boundary) break;
    cursor = path.dirname(cursor);
  }
  chownSync(actual, uid, gid);
  return { chowned: true, uid, gid };
}

function reply(res, status, body) {
  const payload = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { "content-type": "application/json", "content-length": payload.length, "connection": "close" });
  res.end(payload);
}

const server = http.createServer((req, res) => {
  if (req.method !== "POST" || !["/v1/status", "/v1/apply", "/v1/clear", "/v1/chown", "/v1/minecraft/apply", "/v1/minecraft/clear", "/v1/minecraft/usage", "/v1/database/apply", "/v1/database/clear"].includes(req.url || "")) return reply(res, 404, { error: "not found" });
  const length = Number(req.headers["content-length"] ?? 0);
  if (!Number.isInteger(length) || length < 0 || length > 8192) return reply(res, 413, { error: "request too large" });
  const chunks = []; let size = 0;
  req.on("data", (chunk) => { size += chunk.length; if (size > 8192) req.destroy(); else chunks.push(chunk); });
  req.on("end", () => {
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      if (req.url === "/v1/status") return reply(res, 200, { ...statusFor(), ...databaseVolumeStatus() });
      if (req.url === "/v1/apply") return reply(res, 200, quotaApply(body));
      if (req.url === "/v1/chown") return reply(res, 200, volumeChown(body));
      if (req.url === "/v1/minecraft/apply") return reply(res, 200, quotaApply({ ...body, kind: "minecraft" }));
      if (req.url === "/v1/minecraft/clear") return reply(res, 200, quotaClear({ ...body, kind: "minecraft" }));
      if (req.url === "/v1/minecraft/usage") return reply(res, 200, quotaUsage(body));
      if (req.url === "/v1/database/apply") return reply(res, 200, quotaApply({ ...body, kind: "database" }));
      if (req.url === "/v1/database/clear") return reply(res, 200, quotaClear({ ...body, kind: "database" }));
      return reply(res, 200, quotaClear(body));
    } catch (error) { return reply(res, 409, { error: error.message || "quota request failed" }); }
  });
});

server.on("clientError", (_error, socket) => socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n"));
server.listen({ fd: 3 });
