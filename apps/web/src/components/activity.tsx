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
  metadata: Record<string, unknown>;
};

const VERB: Record<string, string> = {
  "platform.bootstrap": "set up Lodestar",
  "auth.login": "signed in",
  "auth.logout": "signed out",
  "auth.session.revoke": "revoked a session",
  "project.create": "created project",
  "project.update": "updated project",
  "project.archive": "archived project",
  "member.invite": "invited",
  "member.invite.revoke": "revoked the invitation for",
  "member.join": "joined the organisation",
  "member.role.change": "changed a member's role",
  "member.remove": "removed a member",
};

export function describe(e: AuditEvent): { verb: string; object?: string } {
  const m = e.metadata as Record<string, string | undefined>;
  const verb = VERB[e.action] ?? e.action;
  if (e.action.startsWith("project.")) return { verb, object: m.name ?? (m.name as undefined) };
  if (e.action === "member.invite" || e.action === "member.invite.revoke") return { verb, object: m.email };
  if (e.action === "member.role.change") return { verb, object: m.to ? `→ ${m.to}` : undefined };
  if (e.action === "auth.login" && e.outcome !== "success") return { verb: "failed to sign in" };
  return { verb };
}

export function OutcomeIcon({ outcome }: { outcome: AuditEvent["outcome"] }) {
  if (outcome === "success") return <CheckCircle2 className="h-3.5 w-3.5 text-ok" aria-label="Succeeded" />;
  if (outcome === "denied") return <ShieldAlert className="h-3.5 w-3.5 text-warn" aria-label="Denied" />;
  return <XCircle className="h-3.5 w-3.5 text-danger" aria-label="Failed" />;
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
