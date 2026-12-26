/**
 * Agent operation kinds: the typed catalogue of every operation the control
 * plane can dispatch to a node agent.
 *
 * Both the API server (gateway.ts) and the agent (operations.ts) import
 * from here, so a new operation kind added to the catalogue forces both
 * sides to handle it at compile time.
 */

// ── Service operations ─────────────────────────────────────────────────────

export const SERVICE_OPERATIONS = [
  "image.build",
  "service.deploy",
  "service.run-job",
  "service.start",
  "service.stop",
  "service.restart",
  "service.routes",
  "service.route_info",
  "service.exec",
  "service.logs",
  "service.remove",
  "service.failover.start",
  "service.failover.stop",
  "service.schedule.backup",
  "service.schedule.restore",
  "service.schedule.backup.delete",
  "service.schedule.data-usage",
  "service.volume.backup",
  "service.volume.restore",
  "service.volume.backup.delete",
  "edge.ensure",
] as const;

// ── Minecraft operations ───────────────────────────────────────────────────

export const MINECRAFT_OPERATIONS = [
  "mc.provision",
  "mc.start",
  "mc.stop",
  "mc.restart",
  "mc.kill",
  "mc.command",
  "mc.remove",
  "mc.files.list",
  "mc.files.read",
  "mc.files.write",
  "mc.files.mkdir",
  "mc.files.delete",
  "mc.files.rename",
  "mc.backup",
  "mc.restore",
  "mc.backup.delete",
  "mc.proxy.reload",
  "mc.network.diagnose",
  "mc.network.backend-diagnose",
  "mc.network.remove",
  "mc.plugins.list",
  "mc.plugins.install",
  "mc.plugins.delete",
] as const;

// ── Database operations ────────────────────────────────────────────────────

export const DATABASE_OPERATIONS = [
  "db.provision",
  "db.apply-storage-quota",
  "db.start",
  "db.stop",
  "db.restart",
  "db.remove",
  "db.status",
  "db.backup",
  "db.restore",
  "db.backup.delete",
  "db.binding.inspect",
  "db.shared.provision",
  "db.shared.create",
  "db.shared.apply-storage-quota",
  "db.shared.drop",
  "db.shared.status",
  "db.shared.stop-server",
  "db.shared.start-server",
  "db.shared.resize",
  "db.shared.size",
  "db.shared.replication.primary-status",
  "db.shared.replication.stop-primary",
  "db.shared.replication.prepare-primary",
  "db.shared.replication.remove-primary-config",
  "db.shared.replication.discard-standby",
  "db.shared.replication.provision-standby",
  "db.shared.replication.promote",
  "db.shared.replication.check-ready",
] as const;

// ── SFTP operations ────────────────────────────────────────────────────────

export const SFTP_OPERATIONS = [
  "sftp.sync",
  "sftp.status",
] as const;

// ── Infrastructure operations ──────────────────────────────────────────────

export const INFRA_OPERATIONS = [
  "runtime.info",
  "container.start",
  "container.stop",
  "container.restart",
  "agent.update",
  "agent.rotate-certificate",
  "network.wireguard.apply",
  "network.spectrum.firewall",
  "network.spectrum.firewall.udp",
  "node.port_reachable",
  "node.listening_ports",
] as const;

// ── All operation kinds ────────────────────────────────────────────────────

export const ALL_OPERATIONS = [
  ...SERVICE_OPERATIONS,
  ...MINECRAFT_OPERATIONS,
  ...DATABASE_OPERATIONS,
  ...SFTP_OPERATIONS,
  ...INFRA_OPERATIONS,
] as const;

export type OperationKind = (typeof ALL_OPERATIONS)[number];

const OPERATION_SET: ReadonlySet<string> = new Set(ALL_OPERATIONS);

export function isOperationKind(value: string): value is OperationKind {
  return OPERATION_SET.has(value);
}

export function operationDomain(kind: OperationKind): "service" | "minecraft" | "database" | "sftp" | "infrastructure" {
  if ((SERVICE_OPERATIONS as readonly string[]).includes(kind)) return "service";
  if ((MINECRAFT_OPERATIONS as readonly string[]).includes(kind)) return "minecraft";
  if ((DATABASE_OPERATIONS as readonly string[]).includes(kind)) return "database";
  if ((SFTP_OPERATIONS as readonly string[]).includes(kind)) return "sftp";
  return "infrastructure";
}
