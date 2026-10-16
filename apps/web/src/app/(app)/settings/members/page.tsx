"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, MailPlus, X } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { Avatar, Badge, Button, ErrorBanner, Field, Modal, Skeleton, timeAgo } from "@/components/ui";
import { api, errorMessage, ArctenApiError, ROLE_LABEL, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

const ROLES = ["org_admin", "operator", "developer", "viewer"] as const;
type Role = (typeof ROLES)[number];
const ROLE_HELP: Record<Role, string> = {
  org_admin: "Full control of the organisation, members and secrets.",
  operator: "Create projects, deploy and operate services, read the audit log.",
  developer: "Deploy services. Can't reveal secrets or delete databases.",
  viewer: "Read-only access.",
};

export default function MembersPage() {
  const { org, user, can } = useOrg();
  const qc = useQueryClient();
  const key = ["members", org.id];
  const q = useQuery({ queryKey: key, queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/members", { params: { path: { orgId: org.id } } })) });
  const [inviting, setInviting] = useState(false);
  const [rowError, setRowError] = useState<string | null>(null);
  const manage = can("org.members.manage");

  async function changeRole(userId: string, role: Role) {
    setRowError(null);
    try {
      await unwrap(api.PATCH("/api/v1/organizations/{orgId}/members/{userId}", { params: { path: { orgId: org.id, userId } }, body: { role } }));
    } catch (err) {
      setRowError(errorMessage(err));
    }
    qc.invalidateQueries({ queryKey: key });
  }
  async function revoke(invitationId: string) {
    setRowError(null);
    try {
      await unwrap(api.DELETE("/api/v1/organizations/{orgId}/invitations/{invitationId}", { params: { path: { orgId: org.id, invitationId } } }));
    } catch (err) {
      setRowError(errorMessage(err));
    }
    qc.invalidateQueries({ queryKey: key });
  }

  return (
    <>
      <div className="mb-4 flex items-center justify-between">
        <p className="text-sm text-muted">People with access to {org.name}.</p>
        {manage && <Button variant="primary" icon={<MailPlus className="h-4 w-4" />} onClick={() => setInviting(true)}>Invite</Button>}
      </div>
      {(q.isError || rowError) && <div className="mb-3"><ErrorBanner message={rowError ?? errorMessage(q.error)} /></div>}

      <div className="card divide-y divide-line">
        {!q.data
          ? [0, 1].map((i) => <div key={i} className="p-4"><Skeleton className="h-8" /></div>)
          : q.data.members.map((m) => (
              <div key={m.userId} className="flex flex-wrap items-center gap-3 px-4 py-3">
                <Avatar name={m.displayName} size={32} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 text-[13px] font-medium">
                    {m.displayName}
                    {m.userId === user.id && <span className="text-2xs font-normal text-subtle">(you)</span>}
                    {m.platformRole !== "none" && <Badge tone="accent">{ROLE_LABEL[m.platformRole]}</Badge>}
                  </div>
                  <div className="truncate text-xs text-subtle">{m.email} · {m.lastLoginAt ? `last seen ${timeAgo(m.lastLoginAt)}` : "never signed in"}</div>
                </div>
                {manage ? (
                  <select className="input h-8 w-auto pr-8 text-xs" value={m.role} aria-label={`Role for ${m.displayName}`} onChange={(e) => changeRole(m.userId, e.target.value as Role)}>
                    {ROLES.map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}
                  </select>
                ) : (
                  <Badge>{ROLE_LABEL[m.role]}</Badge>
                )}
              </div>
            ))}
      </div>

      {manage && q.data && q.data.invitations.length > 0 && (
        <>
          <h2 className="mb-2 mt-8 text-[13px] font-semibold">Pending invitations</h2>
          <div className="card divide-y divide-line">
            {q.data.invitations.map((i) => (
              <div key={i.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                <span className="grid h-8 w-8 place-items-center rounded-full border border-dashed border-line-strong text-subtle"><MailPlus className="h-3.5 w-3.5" /></span>
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-medium">{i.email}</div>
                  <div className="text-xs text-subtle">Invited by {i.invitedBy ?? "—"} · expires {new Date(i.expiresAt).toLocaleDateString("en-AU", { dateStyle: "medium" })}</div>
                </div>
                <Badge tone={i.emailStatus === "delivered" ? "ok" : i.emailStatus === "failed" ? "danger" : "neutral"}>{i.emailStatus === "delivered" ? "Emailed" : i.emailStatus === "failed" ? "Email failed" : i.emailStatus === "pending" ? "Email queued" : i.emailStatus === "expired" ? "Email expired" : i.emailStatus === "cancelled" ? "Email cancelled" : "No email"}</Badge>
                <Badge>{ROLE_LABEL[i.role]}</Badge>
                <Button size="sm" variant="ghost" icon={<X className="h-3.5 w-3.5" />} onClick={() => revoke(i.id)}>Revoke</Button>
              </div>
            ))}
          </div>
        </>
      )}

      <InviteModal open={inviting} onOpenChange={setInviting} onDone={() => qc.invalidateQueries({ queryKey: key })} />
    </>
  );
}

function InviteModal({ open, onOpenChange, onDone }: { open: boolean; onOpenChange: (o: boolean) => void; onDone: () => void }) {
  const { org } = useOrg();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("developer");
  const [link, setLink] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) { setEmail(""); setRole("developer"); setLink(null); setErrors({}); setError(null); setCopied(false); } }, [open]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setErrors({}); setError(null);
    try {
      const r = await unwrap(api.POST("/api/v1/organizations/{orgId}/invitations", { params: { path: { orgId: org.id } }, body: { email, role } }));
      setLink(r.inviteUrl);
      onDone();
    } catch (err) {
      if (err instanceof ArctenApiError && err.body.code === "validation_failed") setErrors(err.fieldErrors());
      else setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open={open} onOpenChange={onOpenChange} title={link ? "Invitation created" : `Invite to ${org.name}`}
      description={link ? "An invitation email is queued. You can also share this one-time link; it's shown once and Arcten keeps only a temporary encrypted delivery copy." : "Create an invitation. Arcten will email the invitee and give you a one-time link to share directly."}
      footer={link ? <Button variant="primary" onClick={() => onOpenChange(false)}>Done</Button> :
        <><Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button><Button variant="primary" type="submit" form="invite" loading={busy}>Create invitation</Button></>}>
      {link ? (
        <div className="flex gap-2">
          <input readOnly className="input font-mono text-xs" value={link} onFocus={(e) => e.target.select()} aria-label="Invitation link" />
          <Button icon={copied ? <Check className="h-3.5 w-3.5 text-ok" /> : <Copy className="h-3.5 w-3.5" />}
            onClick={() => { navigator.clipboard?.writeText(link).then(() => setCopied(true), () => {}); }}>
            {copied ? "Copied" : "Copy"}
          </Button>
        </div>
      ) : (
        <form id="invite" onSubmit={submit} className="space-y-4" noValidate>
          {error && <ErrorBanner message={error} />}
          <Field label="Email" htmlFor="i-email" error={errors.email}>
            <input id="i-email" type="email" className="input" autoFocus value={email} onChange={(e) => setEmail(e.target.value)} />
          </Field>
          <fieldset>
            <legend className="label">Role</legend>
            <div className="space-y-1.5">
              {ROLES.map((r) => (
                <label key={r} className={`flex cursor-pointer items-start gap-2.5 rounded border px-3 py-2 ${role === r ? "border-accent bg-accent/[.07]" : "border-line-strong hover:border-subtle"}`}>
                  <input type="radio" name="role" className="mt-0.5 accent-[rgb(var(--accent))]" checked={role === r} onChange={() => setRole(r)} />
                  <span>
                    <span className="block text-[13px] font-medium">{ROLE_LABEL[r]}</span>
                    <span className="block text-xs text-muted">{ROLE_HELP[r]}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
        </form>
      )}
    </Modal>
  );
}
