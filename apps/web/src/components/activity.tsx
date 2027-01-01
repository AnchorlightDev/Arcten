"use client";

import { CheckCircle2, ShieldAlert, XCircle } from "lucide-react";
import { timeAgo } from "./ui";

export type AuditEvent = {
  id: string;
  occurredAt: string;
  actor: string;
  action: string;
  targetType: string;
  targetId: string | null;
  outcome: "success" | "failure" | "denied";
  ipAddress: string | null;
  correlationId: string | null;
  via: { kind: "app" | "token"; name: string } | null;
  metadata: Record<string, unknown>;
};

const VERB: Record<string, string> = {
  // Auth
  "platform.bootstrap": "set up Arcten",
  "auth.login": "signed in",
  "auth.logout": "signed out",
  "auth.session.revoke": "revoked a session",
  "auth.password_reset.request": "requested a password reset",
  "auth.password_reset.complete": "completed a password reset",
  "auth.cli_token": "used a CLI token",
  "auth.api_token.create": "created an API token",
  "auth.api_token.revoke": "revoked an API token",
  "auth.step_up": "verified step-up MFA",
  // MFA
  "mfa.setup.begin": "started MFA setup",
  "mfa.enable": "enabled MFA",
  "mfa.disable": "disabled MFA",
  "mfa.recovery.regenerate": "regenerated MFA recovery codes",
  // Organisation
  "organization.create": "created organisation",
  "organization.update": "updated organisation settings",
  // Projects
  "project.create": "created project",
  "project.update": "updated project",
  "project.archive": "archived project",
  // Members
  "member.invite": "invited",
  "member.invite.revoke": "revoked the invitation for",
  "member.join": "joined the organisation",
  "member.role.change": "changed a member's role",
  "member.remove": "removed a member",
  // Access control
  "role.create": "created role",
  "role.update": "updated role",
  "role.delete": "deleted role",
  "group.create": "created group",
  "group.update": "updated group",
  "group.delete": "deleted group",
  "group.member.add": "added a member to group",
  "group.member.remove": "removed a member from group",
  "grant.create": "granted permission",
  "grant.revoke": "revoked permission",
  // Services
  "service.create": "created service",
  "service.update": "updated service",
  "service.delete": "deleted service",
  "service.transfer_out": "transferred service out",
  "service.transfer_in": "transferred service in",
  "service.env.update": "updated environment variables for",
  "service.console.command": "ran console command on",
  "service.database_binding.set": "bound database to",
  "service.database_binding.disable": "unbound database from",
  "service.registry_credentials.update": "updated registry credentials for",
  "service.registry_credentials.delete": "removed registry credentials from",
  "service.volume.backup": "backed up volume for",
  "service.volume.restore": "restored volume for",
  "service.volume.backup.delete": "deleted volume backup for",
  "service.volume.backup_schedule.update": "updated backup schedule for",
  "service.failover.policy.update": "updated failover policy for",
  "service.failover.retry": "retried failover for",
  "service.failover.restore-from-backup": "restored from backup for",
  "service.schedule.create": "created scheduled job for",
  "service.schedule.update": "updated scheduled job for",
  "service.schedule.delete": "deleted scheduled job for",
  "service.schedule.run": "manually ran scheduled job for",
  "service.schedule.backup": "backed up scheduled job data for",
  "service.schedule.restore": "restored scheduled job data for",
  "service.schedule.backup.delete": "deleted scheduled job backup for",
  "service.schedule.backup_schedule.update": "updated scheduled job backup schedule for",
  "service.schedule.backup.restore.cross_node": "cross-node restored scheduled job for",
  // Deployments
  "deployment.cancel": "cancelled deployment for",
  "deployment.push": "triggered deployment via push for",
  // Domains
  "domain.add": "added domain to",
  "domain.remove": "removed domain from",
  // Secrets
  "secret.reveal": "revealed a secret value",
  // Databases
  "database.create": "created database",
  "database.delete": "deleted database",
  "database.transfer_out": "transferred database out",
  "database.transfer_in": "transferred database in",
  "database.connection.reveal": "revealed database connection string",
  "database.backup.create": "created database backup",
  "database.backup.restore": "restored database from backup",
  "database.backup.restore.cross_node": "cross-node restored database",
  "database.backup.delete": "deleted database backup",
  "database.backup.schedule.update": "updated database backup schedule",
  "database.backup.protect": "protected database backup",
  "database.backup.release": "released database backup protection",
  "database.import": "imported data into database",
  "database.replication.create": "created database replica",
  "database.replication.auto_failover.update": "updated database auto-failover",
  "database.replication.discard_failed": "discarded failed database replica",
  "database.replication.promote": "promoted database replica",
  // Nodes
  "node.enrollment.create": "created node enrollment token",
  "node.enrollment.revoke": "revoked node enrollment token",
  "node.enroll": "enrolled a node",
  "node.credentials.revoke": "revoked node credentials",
  "node.remove": "removed a node",
  "node.wireguard.reconcile": "reconciled WireGuard for node",
  // Minecraft
  "minecraft.create": "created Minecraft server",
  "minecraft.update": "updated Minecraft server",
  "minecraft.delete": "deleted Minecraft server",
  "minecraft.port.change": "changed port for Minecraft server",
  "minecraft.console.command": "ran console command on Minecraft server",
  "minecraft.file.write": "edited file on Minecraft server",
  "minecraft.file.upload": "uploaded file to Minecraft server",
  "minecraft.file.rename": "renamed file on Minecraft server",
  "minecraft.file.delete": "deleted file on Minecraft server",
  "minecraft.backup.create": "backed up Minecraft server",
  "minecraft.backup.restore": "restored Minecraft server from backup",
  "minecraft.backup.restore.cross_node": "cross-node restored Minecraft server",
  "minecraft.backup.delete": "deleted Minecraft server backup",
  "minecraft.backup.schedule.update": "updated Minecraft backup schedule",
  "minecraft.jar.upload": "uploaded a server jar",
  "minecraft.jar.delete": "deleted a server jar",
  "minecraft.plugin.install": "installed plugin on Minecraft server",
  "minecraft.plugin.upload": "uploaded plugin to Minecraft server",
  "minecraft.plugin.remove": "removed plugin from Minecraft server",
  "minecraft.plugin.update": "updated plugin on Minecraft server",
  "minecraft.plugin.auto_update_setting": "changed plugin auto-update setting",
  "minecraft.spark.install": "installed Spark profiler on Minecraft server",
  "minecraft.network.create": "created private network",
  "minecraft.network.update": "updated private network",
  "minecraft.network.delete": "deleted private network",
  "minecraft.network.backend.add": "added backend to network",
  "minecraft.network.backend.remove": "removed backend from network",
  "minecraft.network.apply": "applied network configuration",
  "minecraft.network.secret.rotate": "rotated network secret",
  // Networking / Ports
  "port.allocate": "allocated a port",
  "port.release": "released a port",
  // DNS / Cloudflare
  "cloudflare.configure": "configured Cloudflare integration",
  "cloudflare.tunnel.create": "created Cloudflare tunnel",
  "cloudflare.tunnel.configure": "configured Cloudflare tunnel",
  "cloudflare.tunnel.remove": "removed Cloudflare tunnel",
  "dns.minecraft.point": "pointed DNS for Minecraft server",
  // GitHub
  "github.app.configure": "configured GitHub app",
  "github.installation.link": "linked GitHub installation",
  "github.installation.unlink": "unlinked GitHub installation",
  "github.webhook": "processed GitHub webhook",
  // SFTP
  "sftp.credential.create": "created SFTP credentials",
  "sftp.credential.revoke": "revoked SFTP credentials",
  // Settings
  "settings.email.update": "updated email settings",
  "settings.email.test": "sent test email",
  "settings.bedrock.refresh": "refreshed Bedrock settings",
  "settings.edge.update": "updated edge settings",
  "settings.minecraft.update": "updated Minecraft settings",
  "oidc.configure": "configured OIDC provider",
  // Monitoring / Alerts
  "monitoring.alert_thresholds.update": "updated alert thresholds",
  "alert.webhook.create": "created alert webhook",
  "alert.webhook.update": "updated alert webhook",
  "alert.webhook.test": "tested alert webhook",
  "alert.webhook.retry": "retried alert webhook",
  "alert.webhook.delete": "deleted alert webhook",
  // Notifications
  "platform_updates.settings": "updated platform update settings",
  "platform_updates.schedule": "scheduled platform update",
  "platform_updates.cancel": "cancelled platform update",
  "platform_updates.updater_token": "generated updater token",
  // Backup storage
  "backup.storage.configure": "configured backup storage",
  "backup.storage.remove": "removed backup storage",
  // Updates
  "updates.settings.update": "updated agent update settings",
  "updates.key.add": "added an update signing key",
  "updates.key.remove": "removed an update signing key",
  "updates.release.publish": "published an agent update",
  "updates.release.withdraw": "withdrew an agent update",
  "updates.rollout.start": "started an agent rollout",
  "updates.release.host_publish": "published a host update",
};

export function describe(e: AuditEvent): { verb: string; object?: string } {
  const m = e.metadata as Record<string, string | undefined>;
  const verb = VERB[e.action] ?? e.action.replace(/\./g, " ");
  if (e.action.startsWith("project.")) return { verb, object: m.name };
  if (e.action === "member.invite" || e.action === "member.invite.revoke") return { verb, object: m.email };
  if (e.action === "member.role.change") return { verb, object: m.to ? `to ${m.to}` : undefined };
  if (e.action === "auth.login" && e.outcome !== "success") return { verb: "failed to sign in" };
  if (e.action === "auth.api_token.create" || e.action === "auth.api_token.revoke") return { verb, object: m.name };
  if (e.action.startsWith("service.") && m.name) return { verb, object: m.name };
  if (e.action.startsWith("database.") && m.name) return { verb, object: m.name };
  if (e.action.startsWith("minecraft.") && m.name) return { verb, object: m.name };
  if (e.action.startsWith("node.") && m.name) return { verb, object: m.name };
  if ((e.action === "role.create" || e.action === "role.update" || e.action === "role.delete") && m.name) return { verb, object: m.name };
  if ((e.action === "group.create" || e.action === "group.update" || e.action === "group.delete") && m.name) return { verb, object: m.name };
  if (e.action === "domain.add" || e.action === "domain.remove") return { verb, object: m.hostname };
  return { verb };
}

export const ACTION_CATEGORIES = [
  ["", "All events"],
  ["auth.", "Authentication"],
  ["mfa.", "MFA"],
  ["member.", "Members"],
  ["project.", "Projects"],
  ["service.", "Services"],
  ["deployment.", "Deployments"],
  ["database.", "Databases"],
  ["minecraft.", "Minecraft"],
  ["node.", "Nodes"],
  ["domain.", "Domains"],
  ["role.", "Roles"],
  ["group.", "Groups"],
  ["grant.", "Permissions"],
  ["cloudflare.", "Cloudflare"],
  ["github.", "GitHub"],
  ["sftp.", "SFTP"],
  ["alert.", "Alerts"],
  ["backup.", "Backups"],
  ["settings.", "Settings"],
  ["secret.", "Secrets"],
] as const;

export function OutcomeIcon({ outcome }: { outcome: AuditEvent["outcome"] }) {
  if (outcome === "success") return <CheckCircle2 className="h-3.5 w-3.5 text-ok" aria-label="Succeeded" />;
  if (outcome === "denied") return <ShieldAlert className="h-3.5 w-3.5 text-warn" aria-label="Denied" />;
  return <XCircle className="h-3.5 w-3.5 text-danger" aria-label="Failed" />;
}

/** Says when someone's action came through a connected app, such as Claude, or an API token. */
export function Via({ via }: { via: AuditEvent["via"] }) {
  if (!via) return null;
  return <span className="text-muted"> through {via.kind === "app" ? "the connected app" : "the API token"} <span className="font-medium text-fg">{via.name}</span></span>;
}

export function ActivityList({ items }: { items: AuditEvent[] }) {
  return (
    <ul className="divide-y divide-line">
      {items.map((e) => {
        const d = describe(e);
        return (
          <li key={e.id} className="flex items-start gap-3 px-4 py-2.5">
            <span className="mt-0.5"><OutcomeIcon outcome={e.outcome} /></span>
            <div className="min-w-0 flex-1 text-[13px]">
              <span className="font-medium">{e.actor}</span> <span className="text-muted">{d.verb}</span>
              {d.object && <span className="font-medium"> {d.object}</span>}
              <Via via={e.via} />
            </div>
            <time className="shrink-0 text-xs text-subtle" dateTime={e.occurredAt} title={new Date(e.occurredAt).toLocaleString("en-AU")}>
              {timeAgo(e.occurredAt)}
            </time>
          </li>
        );
      })}
    </ul>
  );
}
