"use client";

import { Badge } from "@/components/ui";
import { ROLE_LABEL } from "@/lib/api";
import { useOrg } from "@/lib/org";

const PERM_LABEL: Record<string, string> = {
  "org.read": "View organisation",
  "org.members.manage": "Manage members",
  "org.audit.read": "Read audit log",
  "project.read": "View projects",
  "project.create": "Create projects",
  "project.update": "Edit projects",
  "project.delete": "Archive projects",
  "service.deploy": "Deploy services",
  "service.operate": "Operate services & consoles",
  "secret.reveal": "Reveal secrets",
  "database.delete": "Delete databases",
  "node.manage": "Manage nodes",
};

const LATER = [
  ["Authentication", "MFA (TOTP), recovery codes and Microsoft Entra ID via OIDC", "Milestone 7"],
  ["More integrations", "Cloudflare DNS, Sentry", "Milestone 5"],
  ["Storage", "Local and S3-compatible backup targets", "Milestone 5"],
  ["Notifications", "Email, Discord and webhook alerts", "Milestone 5"],
  ["Agent management & updates", "Release channels and controlled agent rollout", "Milestone 7"],
] as const;

export default function OrgSettings() {
  const { org, user } = useOrg();
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <section className="card">
        <h2 className="border-b border-line px-4 py-3 text-[13px] font-semibold">Organisation</h2>
        <dl className="divide-y divide-line text-[13px]">
          {[
            ["Name", org.name],
            ["Slug", <code key="s" className="font-mono text-xs">{org.slug}</code>],
            ["Your role", org.role ? ROLE_LABEL[org.role] : "—"],
            ["Platform role", ROLE_LABEL[user.platformRole] ?? "—"],
            ["Created", new Date(org.createdAt).toLocaleDateString("en-AU", { dateStyle: "medium" })],
          ].map(([k, v]) => (
            <div key={String(k)} className="flex justify-between gap-4 px-4 py-2.5">
              <dt className="text-muted">{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section className="card">
        <h2 className="border-b border-line px-4 py-3 text-[13px] font-semibold">Your permissions here</h2>
        <ul className="flex flex-wrap gap-1.5 p-4">
          {Object.entries(PERM_LABEL).map(([p, label]) => (
            <li key={p}><Badge tone={org.permissions.includes(p) ? "ok" : "neutral"} className={org.permissions.includes(p) ? "" : "opacity-50 line-through"}>{label}</Badge></li>
          ))}
        </ul>
        <p className="px-4 pb-4 text-xs text-subtle">Enforced by the API on every request. The panel only uses this to show or hide controls.</p>
      </section>

      <section className="card lg:col-span-2">
        <h2 className="border-b border-line px-4 py-3 text-[13px] font-semibold">Coming in later milestones</h2>
        <ul className="divide-y divide-line">
          {LATER.map(([t, d, m]) => (
            <li key={t} className="flex flex-col gap-1 px-4 py-3 sm:flex-row sm:items-center sm:gap-4">
              <span className="w-56 shrink-0 text-[13px] font-medium">{t}</span>
              <span className="flex-1 text-xs text-muted">{d}</span>
              <Badge>{m}</Badge>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
